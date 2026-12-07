import { ipcRenderer } from "electron";

const accountArg = process.argv.find(value => value.startsWith("--okscrm-account-id=")) ?? "";
const accountId = accountArg.slice("--okscrm-account-id=".length);
const seen = new Set<string>();
let lastPeer = "";
let messagesPrimed = false;
let lastNotifiedMessageId = "";
let lastNotificationAt = 0;
let lastIdentity = "";
let lastPhotoSrc = "";
let lastPhotoData = "";
let lastLogAt = 0;
let domWatcher: MutationObserver | null = null;
// Translation is automatic and realtime: it is on unless the agent switches it off.
let translationEnabled = true;
let translationLang = "en";
let outgoingTranslateEnabled = false;
let outgoingTranslateLang = "en";
let translationGeneration = 0;
let translatedNodes = new WeakSet<Element>();
const translatingIds = new Set<string>();
let translateReqId = 0;
const translationCache = new Map<string, string>();
function translationCacheKey(text: string, lang: string) { return `${lang}::${text}`; }
function getCachedTranslation(text: string, lang: string): string {
  return translationCache.get(translationCacheKey(text, lang)) || "";
}
function setCachedTranslation(text: string, lang: string, translated: string) {
  if (!translated) return;
  const key = translationCacheKey(text, lang);
  if (translationCache.size > 4000 && !translationCache.has(key)) {
    // Drop oldest entries (Map preserves insertion order).
    const drop = Math.max(1, Math.floor(translationCache.size / 4));
    let i = 0;
    for (const k of translationCache.keys()) { translationCache.delete(k); if (++i >= drop) break; }
  }
  translationCache.set(key, translated);
}
function requestTranslation(text: string, targetLang: string, priority = false): Promise<{ text: string; error?: string }> {
  const cached = getCachedTranslation(text, targetLang);
  if (cached) return Promise.resolve({ text: cached });
  return new Promise((resolve) => {
    const id = ++translateReqId;
    let done = false;
    let timer = 0;
    const finish = (value: string, error?: string) => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      ipcRenderer.removeListener("tg:translate-result", onResult);
      const out = String(value || "");
      if (out) setCachedTranslation(text, targetLang, out);
      resolve({ text: out, error: error || undefined });
    };
    const onResult = (_event: any, payload: any) => {
      if (payload?.id === id) finish(String(payload?.text || ""), String(payload?.error || ""));
    };
    // The send preview is user-blocking, so give it a longer window than
    // background message overlays (and main runs it with priority).
    timer = window.setTimeout(() => finish("", "Translation timed out"), priority ? 20000 : 12000);
    ipcRenderer.on("tg:translate-result", onResult);
    try { ipcRenderer.send("tg:translate", { id, text, targetLang, priority }); }
    catch (e: any) { finish("", String(e?.message || e || "Translation request failed")); }
  });
}

function translationActive(): boolean {
  return translationEnabled;
}

function log(...args: unknown[]) {
  try { console.log("[okscrm-tg]", ...args); } catch {}
  try { ipcRenderer.send("tg:debug", args); } catch {}
}

function safeGet(key: string): string {
  try { return localStorage.getItem(key) ?? ""; } catch { return ""; }
}

function extractId(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? String(value) : "";
  if (typeof value === "string") {
    const text = value.trim();
    if (!text) return "";
    if (/^\d{3,}$/.test(text)) return text;
    try {
      const parsed = JSON.parse(text);
      if (parsed !== value) return extractId(parsed);
    } catch {}
    return "";
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of ["userId", "user_id", "id", "peerId", "peer_id"]) {
      const id = extractId(record[key]);
      if (id) return id;
    }
  }
  return "";
}

function getOwnUserId(): string {
  for (const key of ["user_auth", "account1", "account2", "account3", "account4"]) {
    const id = extractId(safeGet(key));
    if (id) return id;
  }
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i) || "";
      if (!/auth|account|user|session/i.test(key)) continue;
      const raw = localStorage.getItem(key) || "";
      if (!raw || raw.length > 4000) continue;
      const id = extractId(raw);
      if (id) return id;
    }
  } catch {}
  return "";
}

function sameId(record: any, id: string): boolean {
  if (!record || !id) return false;
  const values = [record.id, record.userId, record.user_id, record.peerId, record.peer_id];
  const target = Number(id);
  return values.some(value => {
    if (value === undefined || value === null) return false;
    if (String(value) === id) return true;
    const numeric = Number(value);
    return Number.isFinite(numeric) && Number.isFinite(target) && numeric === target;
  });
}

function openDb(name: string): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(name);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
      request.onsuccess = () => resolve(request.result);
    } catch {
      resolve(null);
    }
  });
}

function readAll(db: IDBDatabase, storeName: string): Promise<any[]> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, "readonly");
      const request = tx.objectStore(storeName).getAll();
      request.onsuccess = () => resolve(Array.isArray(request.result) ? request.result : []);
      request.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

// Fetch only the users a chat list references instead of copying the whole
// Telegram user store every scan. Falls back to a full read if the store's key
// type differs from what we assumed.
function readManyById(db: IDBDatabase, storeName: string, ids: string[]): Promise<any[]> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(storeName, "readonly");
      const store = tx.objectStore(storeName);
      const out: any[] = [];
      let remaining = ids.length;
      if (!remaining) return resolve(out);
      const finish = () => {
        remaining -= 1;
        if (remaining === 0) resolve(out);
      };
      for (const id of ids) {
        const numeric = Number(id);
        const primary = store.get(Number.isFinite(numeric) ? numeric : id);
        primary.onsuccess = () => {
          if (primary.result !== undefined && primary.result !== null) {
            out.push(primary.result);
            finish();
            return;
          }
          const fallback = store.get(String(id));
          fallback.onsuccess = () => {
            if (fallback.result !== undefined && fallback.result !== null) out.push(fallback.result);
            finish();
          };
          fallback.onerror = finish;
        };
        primary.onerror = finish;
      }
    } catch {
      resolve([]);
    }
  });
}

async function listTwebDatabases(): Promise<string[]> {
  const names: string[] = [];
  try {
    if (typeof indexedDB.databases === "function") {
      const databases = await indexedDB.databases();
      for (const database of databases) {
        if (database.name && database.name.includes("tweb")) names.push(database.name);
      }
    }
  } catch {}
  for (const fallback of ["tweb-account-1", "tweb-account-2", "tweb-account-3", "tweb-account-4", "tweb"]) {
    if (!names.includes(fallback)) names.push(fallback);
  }
  names.sort((a, b) => Number(b.includes("account")) - Number(a.includes("account")));
  return names;
}

async function readUserFromTweb(myId: string): Promise<{ name: string; username: string; phone: string; photoId: string } | null> {
  const databases = await listTwebDatabases();
  for (const databaseName of databases) {
    const db = await openDb(databaseName);
    if (!db) continue;
    try {
      if (!db.objectStoreNames.contains("users")) continue;
      const users = await readAll(db, "users");
      if (!users.length) continue;
      let user = myId ? users.find((item: any) => sameId(item?.user ?? item, myId)) : null;
      if (!user && users.length === 1) user = users[0];
      if (!user) continue;
      const record: any = user.user ?? user;
      const name = [record.first_name ?? record.firstName, record.last_name ?? record.lastName]
        .filter((part: unknown) => typeof part === "string" && part.trim())
        .join(" ")
        .trim();
      const rawUsername = record.username ?? record.usernames?.[0]?.username ?? record.usernames?.[0] ?? "";
      const username = typeof rawUsername === "string" ? rawUsername.trim().replace(/^@/, "") : "";
      const phoneRaw = record.phone ? String(record.phone) : "";
      const phone = phoneRaw ? (phoneRaw.startsWith("+") ? phoneRaw : `+${phoneRaw}`) : "";
      const photoId = record.photo?.photo_id ?? record.photo?.photoId ?? record.photo_id ?? "";
      const result = { name, username, phone, photoId: photoId ? String(photoId) : "" };
      log("tweb user", databaseName, result);
      if (name || username || phone || result.photoId) return result;
    } finally {
      try { db.close(); } catch {}
    }
  }
  return null;
}

async function blobToDataUrl(blob: Blob): Promise<string> {
  if (!blob.type.startsWith("image/")) return "";
  try {
    if (typeof createImageBitmap === "function") {
      const bitmap = await createImageBitmap(blob);
      const size = 128;
      const canvas = document.createElement("canvas");
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.drawImage(bitmap, 0, 0, size, size);
        bitmap.close?.();
        return canvas.toDataURL("image/jpeg", 0.86);
      }
      bitmap.close?.();
    }
  } catch {}
  const dataUrl = await new Promise<string>((resolve) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.onerror = () => resolve("");
    reader.readAsDataURL(blob);
  });
  return dataUrl.slice(0, 400000);
}

async function toDataUrl(src: string): Promise<string> {
  if (!src) return "";
  if (src.startsWith("data:")) return src.slice(0, 400000);
  try {
    const res = await fetch(src, { credentials: "include" });
    return await blobToDataUrl(await res.blob());
  } catch {
    return "";
  }
}

async function findCachedAvatar(myId: string, photoId: string): Promise<string> {
  if (!("caches" in window)) return "";
  try {
    const names = await caches.keys();
    for (const cacheName of names) {
      const cache = await caches.open(cacheName);
      const requests = await cache.keys();
      for (const req of requests) {
        const url = req.url;
        const match = (photoId && url.includes(photoId)) || (myId && url.includes("peerPhoto") && url.includes(myId));
        if (!match) continue;
        const response = await cache.match(req);
        if (response) {
          const data = await blobToDataUrl(await response.blob());
          if (data) return data;
        }
      }
    }
  } catch {}
  return "";
}

function findDomAvatar(myId: string): string {
  if (!myId) return "";
  const selectors = [
    `[data-peer-id="${myId}"] img.avatar-photo`,
    `[data-peer-id="${myId}"] img`,
    `avatar-element[data-peer-id="${myId}"] img`,
    `.sidebar-header [data-peer-id="${myId}"] img`,
    `.sidebar-header [data-peer-id="${myId}"] canvas`,
  ];
  for (const selector of selectors) {
    const img = document.querySelector<HTMLImageElement>(selector);
    const src = img?.currentSrc || img?.src || "";
    if (src && !src.startsWith("data:image/svg")) return src;
  }
  const header = document.querySelector<HTMLElement>(".sidebar-header, .sidebar-header__avatar, #column-left .sidebar-header");
  const headerPeer = header && (header.closest(`[data-peer-id="${myId}"]`) || header.querySelector(`[data-peer-id="${myId}"]`));
  if (headerPeer || !header?.querySelector("[data-peer-id]")) {
    const img = header?.querySelector<HTMLImageElement>("img.avatar-photo, img");
    const src = img?.currentSrc || img?.src || "";
    if (src && !src.startsWith("data:image/svg")) return src;
  }
  const nodes = document.querySelectorAll<HTMLElement>(`[data-peer-id="${myId}"], avatar-element[data-peer-id="${myId}"]`);
  for (const node of Array.from(nodes)) {
    const background = getComputedStyle(node).backgroundImage || "";
    const match = background.match(/url\(["']?(.*?)["']?\)/);
    if (match?.[1] && !match[1].startsWith("data:image/svg")) return match[1];
  }
  return "";
}

function findDomName(): string {
  const selectors = [
    ".profile-container .peer-title",
    ".profile-avatars-info .peer-title",
    ".profile-info .peer-title",
    ".sidebar-header .peer-title",
    ".sidebar-header__title",
  ];
  for (const selector of selectors) {
    const text = document.querySelector(selector)?.textContent?.trim();
    if (text) return text;
  }
  return "";
}

function findDomUsername(): string {
  const selectors = [
    ".profile-container .peer-subtitle",
    ".profile-avatars-info .peer-subtitle",
    ".profile-info .peer-subtitle",
    ".sidebar-header__subtitle",
  ];
  for (const selector of selectors) {
    const text = document.querySelector(selector)?.textContent?.trim() || "";
    if (text.startsWith("@")) return text.slice(1);
  }
  return "";
}

function activePeer() {
  const hash = location.hash;
  const match = hash.match(/#(?:@)?(-?\d{5,20}|[a-zA-Z0-9_]{3,32})/);
  return match?.[1] ?? "";
}

// Client name shown in the open chat header, used in notifications. Falls back
// to the generic label only when Telegram has not rendered the header yet.
function openChatTitle() {
  const el = document.querySelector<HTMLElement>(
    "#column-center .chat-info .peer-title, #column-center .chat-info .user-title, #column-center .top .peer-title, .chat-info .peer-title, .chat-info .user-title"
  );
  return (el?.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80);
}

type ResolvedPeer = { peerId: string; clientName: string; telegramUsername: string; phoneNumber: string };

// Cache of Telegram Web's own user store so that resolving a chat does not read
// the whole IndexedDB on every DOM change.
let twebUsers: { at: number; byId: Map<string, any>; byUsername: Map<string, any> } | null = null;

function userRecordOf(item: any): any { return item?.user ?? item; }

async function loadTwebUsers(force = false) {
  if (!force && twebUsers && Date.now() - twebUsers.at < 15000) return twebUsers;
  const byId = new Map<string, any>();
  const byUsername = new Map<string, any>();
  for (const databaseName of await listTwebDatabases()) {
    const db = await openDb(databaseName);
    if (!db) continue;
    try {
      if (!db.objectStoreNames.contains("users")) continue;
      for (const item of await readAll(db, "users")) {
        const record = userRecordOf(item);
        const id = extractId(record?.id ?? record?.user_id ?? record?.userId);
        if (!id) continue;
        byId.set(id, record);
        const rawUsername = record.username ?? record.usernames?.[0]?.username ?? record.usernames?.[0] ?? "";
        if (typeof rawUsername === "string" && rawUsername) byUsername.set(rawUsername.replace(/^@/, "").toLowerCase(), record);
      }
    } finally { try { db.close(); } catch {} }
  }
  twebUsers = { at: Date.now(), byId, byUsername };
  return twebUsers;
}

function describeUser(record: any) {
  const name = [record?.first_name ?? record?.firstName, record?.last_name ?? record?.lastName]
    .filter((part: unknown) => typeof part === "string" && part.trim()).join(" ").trim();
  const rawUsername = record?.username ?? record?.usernames?.[0]?.username ?? record?.usernames?.[0] ?? "";
  const username = typeof rawUsername === "string" ? rawUsername.replace(/^@/, "").trim() : "";
  const phoneRaw = record?.phone ? String(record.phone) : "";
  return { name, username, phone: phoneRaw ? (phoneRaw.startsWith("+") ? phoneRaw : `+${phoneRaw}`) : "" };
}

// The URL route can be a numeric id or a @username. Resolve it to the stable
// numeric Telegram id (plus username/phone when known) so the same client is
// recognised no matter how each agent or account happened to open the chat.
async function resolvePeer(routeKey: string): Promise<ResolvedPeer | null> {
  const headerName = document.querySelector(".chat-info .peer-title, .top .peer-title, header h3, header [title]")?.textContent?.trim() || "";
  let peerId = /^\d+$/.test(routeKey) ? routeKey : "";
  let record: any = null;
  let users = await loadTwebUsers();
  if (!peerId) {
    // Prefer the id Telegram Web put on the open chat's header avatar.
    const domId = document.querySelector<HTMLElement>(".chat-info [data-peer-id], .top [data-peer-id], .sidebar-header.chat-info [data-peer-id]")?.getAttribute("data-peer-id") || "";
    if (/^\d+$/.test(domId)) peerId = domId;
    else {
      record = users.byUsername.get(routeKey.toLowerCase()) ?? (await loadTwebUsers(true)).byUsername.get(routeKey.toLowerCase());
      const id = extractId(record?.id ?? record?.user_id ?? record?.userId);
      if (id) peerId = id;
    }
  }
  // Negative ids are groups/channels; they are never clients.
  if (!peerId || peerId.startsWith("-")) return null;
  record = record ?? users.byId.get(peerId) ?? (await loadTwebUsers(true)).byId.get(peerId);
  const info = describeUser(record);
  return {
    peerId,
    clientName: info.name || headerName || "Telegram contact",
    telegramUsername: info.username || (/^\d+$/.test(routeKey) ? "" : routeKey),
    phoneNumber: info.phone
  };
}

let reportToken = 0;
async function reportPeer(force = false) {
  const routeKey = activePeer();
  if (!routeKey || (!force && routeKey === lastPeer)) return;
  const changed = routeKey !== lastPeer;
  lastPeer = routeKey;
  if (changed) {
    // Starting from a fresh baseline means the history of the newly opened chat
    // is never mistaken for a batch of brand-new incoming messages.
    messagesPrimed = false;
    seen.clear();
    lastNotifiedMessageId = "";
    translateOpenChatSoon();
  }
  const token = ++reportToken;
  // Telegram renders the header asynchronously; try again shortly if the peer
  // cannot be resolved on the first attempt.
  for (const wait of [0, 400, 1200]) {
    if (wait) await new Promise(resolve => setTimeout(resolve, wait));
    if (token !== reportToken || activePeer() !== routeKey) return;
    const peer = await resolvePeer(routeKey).catch(() => null);
    if (!peer) continue;
    ipcRenderer.send("tg:peer-detected", { accountId, ...peer, isArchived: false });
    return;
  }
}

async function detectIdentity() {
  const myId = getOwnUserId();
  const isLoginScreen = !!document.querySelector(".page-signQR, .page-authCode, .auth-form");
  const hasChatDom = !!document.querySelector(".chatlist, .chatlist-chat, .chatlist-container, .chats-container, .input-message-input, .sidebar-header");
  const isLoggedIn = !isLoginScreen && (!!myId || hasChatDom);
  const status = isLoggedIn ? "ONLINE" : "OFFLINE";

  let telegramName = "";
  let telegramUsername = "";
  let phoneNumber = "";
  let profilePhoto = "";

  if (isLoggedIn) {
    const twebUser = await readUserFromTweb(myId);
    if (twebUser) {
      telegramName = twebUser.name;
      telegramUsername = twebUser.username;
      phoneNumber = twebUser.phone;
    }

    if (!telegramName) telegramName = findDomName();
    if (!telegramUsername) telegramUsername = findDomUsername();

    const domPhotoSrc = findDomAvatar(myId);
    if (domPhotoSrc) {
      if (domPhotoSrc !== lastPhotoSrc || !lastPhotoData) {
        const converted = await toDataUrl(domPhotoSrc);
        if (converted) {
          lastPhotoSrc = domPhotoSrc;
          lastPhotoData = converted;
        }
      }
      profilePhoto = lastPhotoData;
    } else if (lastPhotoData) {
      profilePhoto = lastPhotoData;
    } else if (twebUser?.photoId || myId) {
      const cached = await findCachedAvatar(myId, twebUser?.photoId || "");
      if (cached) {
        lastPhotoData = cached;
        profilePhoto = cached;
      }
    }
  } else {
    lastPhotoSrc = "";
    lastPhotoData = "";
  }

  const key = JSON.stringify({ status, telegramUserId: isLoggedIn ? myId : "", telegramName, telegramUsername, phoneNumber, photo: profilePhoto ? profilePhoto.slice(0, 80) : "" });
  if (key === lastIdentity) return;
  lastIdentity = key;
  const payload = { accountId, status, telegramUserId: isLoggedIn ? myId : "", telegramName, telegramUsername, phoneNumber, profilePhoto };
  const now = Date.now();
  if (now - lastLogAt > 5000) {
    lastLogAt = now;
    log("identity", { accountId, status, myId, telegramName, telegramUsername, phoneNumber, hasPhoto: !!profilePhoto });
  }
  ipcRenderer.send("tg:identity", payload);
}

function ensureTranslationStyle() {
  let style = document.getElementById("okscrm-translate-style") as HTMLStyleElement | null;
  if (!style) {
    style = document.createElement("style");
    style.id = "okscrm-translate-style";
    document.head.appendChild(style);
  }
  style.textContent = `
    .okscrm-translation {
      margin-top: 6px;
      padding: 6px 8px;
      border-radius: 8px;
      background: rgba(var(--primary-color-rgb, 51,144,236), 0.08);
      border: 1px solid rgba(var(--primary-color-rgb, 51,144,236), 0.14);
      font-size: 0.93em;
      line-height: 1.45;
      color: var(--primary-text-color, #1f2937);
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      word-break: break-word;
      max-width: 100%;
      min-width: 0;
      box-sizing: border-box;
      display: block;
    }
    .bubble.is-out .okscrm-translation, .bubble.own .okscrm-translation {
      background: rgba(255,255,255,0.18);
      border-color: rgba(255,255,255,0.22);
      color: inherit;
    }
    .okscrm-translation-label {
      font-size: 10px;
      font-weight: 600;
      letter-spacing: .03em;
      color: var(--secondary-text-color, #6b7280);
      margin-bottom: 3px;
      text-transform: uppercase;
      user-select: none;
    }
    .bubble.is-out .okscrm-translation-label, .bubble.own .okscrm-translation-label {
      color: inherit;
      opacity: 0.75;
    }
    .okscrm-translation-body {
      font-style: italic;
    }
    .okscrm-translation.is-loading {
      opacity: 0.85;
    }
    .okscrm-translation.is-loading .okscrm-translation-body {
      color: var(--secondary-text-color, #6b7280);
    }
    .okscrm-translation.is-loading .okscrm-translation-label::after {
      content: "";
      display: inline-block;
      width: 10px;
      height: 10px;
      margin-left: 6px;
      border: 2px solid rgba(var(--primary-color-rgb, 51,144,236), 0.25);
      border-top-color: rgba(var(--primary-color-rgb, 51,144,236), 0.9);
      border-radius: 50%;
      vertical-align: -1px;
      animation: okscrm-translate-spin 0.8s linear infinite;
    }
    @keyframes okscrm-translate-spin { to { transform: rotate(360deg); } }
    .okscrm-translation.is-error .okscrm-translation-body { color: #b45309; font-style: normal; }
    .okscrm-translation-retry {
      margin-top: 6px;
      border: 0;
      border-radius: 6px;
      padding: 4px 8px;
      font: inherit;
      font-size: 11px;
      font-weight: 600;
      cursor: pointer;
      background: rgba(var(--primary-color-rgb, 51,144,236), 0.12);
      color: inherit;
    }
    .okscrm-translation-retry:hover { background: rgba(var(--primary-color-rgb, 51,144,236), 0.2); }
    .bubble .okscrm-translation, .bubble-content .okscrm-translation, .message .okscrm-translation { max-width: 100%; min-width: 0; overflow: visible; }
  `;
}

function isDateOrServiceBubble(message: Element): boolean {
  const cl = (message as HTMLElement).className || "";
  if (/service|is-date|date-group|bubble-first-day/i.test(cl)) return true;
  if (message.matches(".bubbles-date-group, .service, .is-date, .bubble.service")) return true;
  return false;
}

function isOutgoingMessage(message: Element): boolean {
  if (message.matches(".is-out, .own, .message.is-out, .bubble.is-out")) return true;
  if (message.closest(".is-out, .own")) return true;
  return !!message.querySelector(".bubble.is-out, .is-out");
}

function removeTranslationOverlays() {
  document.querySelectorAll(".okscrm-translation").forEach((node) => node.remove());
  translatedNodes = new WeakSet<Element>();
  translationPending.clear();
  translatingIds.clear();
  translationGeneration += 1;
  if (translationObserver) {
    translationObserver.disconnect();
    translationObserver = null;
  }
  translationObserverRoot = null;
}

function getMessageTextEl(message: Element): HTMLElement | null {
  if (isDateOrServiceBubble(message)) return null;
  const selectors = [
    ".translatable-message",
    ".text-content.with-entities",
    ".text-content",
    ".message-content .text",
    ".text",
    "[dir=\"auto\"]",
  ];
  for (const sel of selectors) {
    const el = message.querySelector<HTMLElement>(sel);
    if (!el) continue;
    const clone = el.cloneNode(true) as HTMLElement;
    clone.querySelectorAll(".time, .time-inner, .transcribed-text, .reactions, .reply-markup, .okscrm-translation").forEach((n) => n.remove());
    const txt = (clone.innerText || clone.textContent || "").trim();
    if (txt) return el;
  }
  // Fallback: log structure for diagnosis
  const html = (message as HTMLElement).innerHTML || "";
  log("translate-no-textel", { mid: message.getAttribute("data-mid"), cls: (message as HTMLElement).className?.slice(0,60), html: html.slice(0,300) });
  return null;
}

// Messages whose text is not rendered yet, or whose translation failed, are
// retried instead of being given up on forever.
const retryState = new WeakMap<Element, { at: number; fails: number }>();
function deferRetry(message: Element, fail: boolean) {
  const prev = retryState.get(message);
  const fails = fail ? (prev?.fails ?? 0) + 1 : (prev?.fails ?? 0);
  retryState.set(message, { at: Date.now() + (fail ? Math.min(2000 * fails, 15000) : 600), fails });
}
function retryNotDue(message: Element): boolean {
  const state = retryState.get(message);
  return !!state && state.at > Date.now();
}

let translateDebugCount = 0;
async function translateMessageNode(message: Element) {
  if (!translationActive()) { log("translate-inactive"); return; }
  if (isDateOrServiceBubble(message)) { translatedNodes.add(message); return; }
  if (retryNotDue(message)) { log("translate-retry-not-due", { mid: message.getAttribute("data-mid") }); return; }
  const textEl = getMessageTextEl(message);
  if (!textEl) { log("translate-skip-no-text", { mid: message.getAttribute("data-mid"), cls: (message as HTMLElement).className?.slice(0,60) }); deferRetry(message, false); return; }
  const clone = textEl.cloneNode(true) as HTMLElement;
  clone.querySelectorAll(".time, .time-inner, .transcribed-text, .reactions, .reply-markup, .okscrm-translation").forEach((n) => n.remove());
  const raw = (clone.innerText || clone.textContent || "").trim();
  if (!raw || raw.length < 2 || raw.length > 4000) { log("translate-skip-raw", { mid: message.getAttribute("data-mid"), len: raw.length }); deferRetry(message, false); return; }
  const existing = message.querySelector<HTMLElement>(".okscrm-translation");
  if (existing) {
    if (existing.dataset.src === raw && existing.dataset.state === "done") { translatedNodes.add(message); return; }
    if (existing.dataset.src === raw && existing.dataset.state === "error") { /* allow retry */ }
    else if (existing.dataset.src === raw && existing.dataset.state === "loading") { /* stale loading overlay; replace below */ }
    existing.remove();
    translatedNodes.delete(message);
  }
  const mid = message.getAttribute("data-mid") || message.getAttribute("data-message-id") || `text-${raw.slice(0, 80)}`;
  if (translatingIds.has(mid)) return;
  translatingIds.add(mid);
  const generation = translationGeneration;
  const host = textEl.closest(".bubble-content") || textEl.closest(".message") || message;
  const insertOverlay = (text: string, state: "loading" | "done" | "error") => {
    ensureTranslationStyle();
    const prev = message.querySelector<HTMLElement>(".okscrm-translation");
    if (prev) prev.remove();
    const wrap = document.createElement("div");
    wrap.className = "okscrm-translation" + (state === "loading" ? " is-loading" : state === "error" ? " is-error" : "");
    wrap.dataset.src = raw;
    wrap.dataset.state = state;
    const label = document.createElement("div");
    label.className = "okscrm-translation-label";
    label.textContent = state === "loading" ? `Translating (${translationLang})...` : state === "error" ? `Translation unavailable (${translationLang})` : `Translated (${translationLang})`;
    const body = document.createElement("div");
    body.className = "okscrm-translation-body";
    body.textContent = text;
    wrap.appendChild(label);
    wrap.appendChild(body);
    if (state === "error") {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "okscrm-translation-retry";
      retry.textContent = "Retry translation";
      retry.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        retryState.delete(message);
        translatedNodes.delete(message);
        const current = message.querySelector<HTMLElement>(".okscrm-translation");
        if (current) current.remove();
        translationPending.add(message);
        void runTranslationQueue();
      });
      wrap.appendChild(retry);
    }
    host.appendChild(wrap);
    return wrap;
  };
  try {
    const cached = getCachedTranslation(raw, translationLang);
    let translated = cached;
    let translateError = "";
    if (!translated) {
      insertOverlay("Translating...", "loading");
      const result = await requestTranslation(raw, translationLang);
      translated = result.text;
      translateError = result.error || "";
    }
    if (generation !== translationGeneration || !translationActive()) {
      const pending = message.querySelector<HTMLElement>(".okscrm-translation.is-loading");
      if (pending) pending.remove();
      return;
    }
    if (!translated) {
      const errText = translateError || "Translation failed";
      log("translate-empty-result", { mid, error: errText });
      deferRetry(message, true);
      insertOverlay(errText, "error");
      return;
    }
    const existingOverlay = message.querySelector<HTMLElement>(".okscrm-translation");
    if (existingOverlay?.dataset.state === "done" && existingOverlay.dataset.src === raw) {
      translatedNodes.add(message);
      return;
    }
    log("translate-injecting", { mid, len: raw.length, cached: !!cached });
    insertOverlay(String(translated), "done");
    translatedNodes.add(message);
    if (translateDebugCount < 20) { translateDebugCount++; log("translated-ok", { mid }); }
  } catch (e: any) {
    deferRetry(message, true);
    log("translate-error", { mid, err: String(e?.message || e) });
    try { insertOverlay("Could not translate this message. Check your connection and retry.", "error"); } catch {}
  }
  finally { translatingIds.delete(mid); }
}

let translationSweepTimer: number | null = null;
let translationObserver: IntersectionObserver | null = null;
const translationPending = new Set<Element>();
let translationRunning = false;

async function runTranslationQueue() {
  if (translationRunning || !translationActive()) return;
  translationRunning = true;
  try {
    const concurrency = 4;
    const workers: Promise<void>[] = [];
    const runWorker = async () => {
      while (translationActive() && translationPending.size) {
        // Newest message first so a fresh incoming message is translated before
        // any backlog of older history.
        let next: Element | undefined;
        for (const el of translationPending) next = el;
        if (!next) break;
        translationPending.delete(next);
        await translateMessageNode(next);
      }
    };
    for (let i = 0; i < concurrency; i++) workers.push(runWorker());
    await Promise.all(workers);
  } finally {
    translationRunning = false;
    if (translationActive() && translationPending.size) void runTranslationQueue();
  }
}

let translationObserverRoot: Element | null = null;
function ensureTranslationObserver() {
  const root = document.querySelector(".bubbles-inner, .bubbles, #column-center .scrollable, .scrollable-y") || null;
  if (translationObserver && translationObserverRoot === root) return translationObserver;
  if (translationObserver) { translationObserver.disconnect(); translationObserver = null; }
  translationObserverRoot = root;
  translationObserver = new IntersectionObserver((entries) => {
    let queued = 0;
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const el = entry.target;
      translationObserver?.unobserve(el);
      if (translationActive() && !translatedNodes.has(el)) {
        translationPending.add(el);
        queued++;
      }
    }
    if (queued) void runTranslationQueue();
  }, { root: root as Element | null, rootMargin: "400px 0px", threshold: 0.01 });
  return translationObserver;
}

let lastTranslateLog = 0;
async function translateVisibleMessages() {
  if (!translationActive()) return;
  if (document.hidden) return;
  // Only ever look at the conversation that is currently open.
  const chatRoot = document.querySelector(".bubbles, .bubbles-inner, #column-center .chat, #column-center, .column-center");
  if (!chatRoot) {
    const now = Date.now();
    if (now - lastTranslateLog > 5000) { lastTranslateLog = now; log("translate-no-chatRoot", { peer: activePeer(), hash: location.hash }); }
    return;
  }
  const peer = activePeer();
  if (!peer) {
    // Some Telegram Web K routes don't match our hash pattern; if a chat is
    // visibly open, translate it anyway instead of doing nothing.
    const hasMessages = !!chatRoot.querySelector("[data-mid], [data-message-id]");
    if (!hasMessages) {
      const now = Date.now();
      if (now - lastTranslateLog > 5000) { lastTranslateLog = now; log("translate-no-peer", { hash: location.hash, href: location.href }); }
      return;
    }
  }
  const obs = ensureTranslationObserver();
  const rawAll = Array.from(chatRoot.querySelectorAll("[data-mid], [data-message-id]"));
  // Translated nodes are rechecked cheaply for edits; everything else is queued.
  // If Telegram re-rendered a bubble and dropped our overlay, re-translate it.
  const all = rawAll.filter((m) => {
    if (isDateOrServiceBubble(m) || retryNotDue(m)) return false;
    if (!translatedNodes.has(m)) return true;
    return !m.querySelector(".okscrm-translation");
  });
  const now = Date.now();
  if (now - lastTranslateLog > 5000) {
    lastTranslateLog = now;
    log("translate-scan", { peer: activePeer(), raw: rawAll.length, eligible: all.length, pending: translationPending.size, hash: location.hash });
  }
  if (!all.length) return;
  const viewportBottom = window.innerHeight + 400;
  let added = 0, observed = 0;
  for (const msg of all) {
    // Translate what is on screen right away; lazily observe the rest.
    const rect = msg.getBoundingClientRect();
    if (rect.bottom >= -400 && rect.top <= viewportBottom) {
      translationPending.add(msg);
      added++;
    } else {
      obs.observe(msg);
      observed++;
    }
  }
  const now2 = Date.now();
  if (now2 - lastTranslateLog < 1000 || added + observed > 0) log("translate-queue", { added, observed, pending: translationPending.size, vh: window.innerHeight });
  if (translationPending.size) void runTranslationQueue();
}

function translateOpenChatSoon() {
  if (!translationActive()) return;
  scheduleTranslationSweep();
  const peer = activePeer();
  // Telegram renders a chat asynchronously, so retry briefly after opening it.
  for (const wait of [250, 700, 1500, 3000]) {
    window.setTimeout(() => {
      if (translationActive() && activePeer() === peer) void translateVisibleMessages();
    }, wait);
  }
}

function scheduleTranslationSweep() {
  if (!translationActive() || translationSweepTimer) return;
  translationSweepTimer = window.setTimeout(() => {
    translationSweepTimer = null;
    void translateVisibleMessages();
  }, 60);
}

// Realtime path: translate a message the moment Telegram adds (or edits) it,
// without waiting for the debounced sweep.
function translateAddedNodes(mutations: MutationRecord[]) {
  if (!translationActive()) return;
  if (!activePeer()) {
    const chatRoot = document.querySelector(".bubbles, .bubbles-inner, #column-center .chat, #column-center, .column-center");
    if (!chatRoot || !chatRoot.querySelector("[data-mid], [data-message-id]")) return;
  }
  let queued = false;
  for (const mutation of mutations) {
    const targets: Node[] = Array.from(mutation.addedNodes);
    if (mutation.type === "characterData") targets.push(mutation.target);
    for (const node of targets) {
      const el = node instanceof Element ? node : node.parentElement;
      if (!el || el.closest(".okscrm-translation")) continue;
      const found = new Set<Element>();
      const owner = el.closest("[data-mid], [data-message-id]");
      if (owner) found.add(owner);
      el.querySelectorAll("[data-mid], [data-message-id]").forEach((m) => found.add(m));
      for (const m of found) {
        if (isDateOrServiceBubble(m)) continue;
        // A re-render or edit inside an already translated bubble must be rechecked.
        if (translatedNodes.has(m) && !m.querySelector(".okscrm-translation")) translatedNodes.delete(m);
        else if (translatedNodes.has(m) && !mutation.addedNodes.length && mutation.type !== "characterData") continue;
        retryState.delete(m);
        translationPending.add(m);
        queued = true;
      }
    }
  }
  if (queued) void runTranslationQueue();
}

function scanNewMessages() {
  const peerId = activePeer();
  if (!peerId) return;
  // Restrict detection to the open conversation, never the whole chat list.
  const chatRoot = document.querySelector(".bubbles, .bubbles-inner, #column-center .chat, #column-center, .column-center");
  if (!chatRoot) return;
  // Reverse query: grab only the newest bubble instead of walking every message.
  const bubbles = chatRoot.querySelectorAll("[data-mid], [data-message-id]");
  if (!bubbles.length) return;
  const last = bubbles[bubbles.length - 1] as HTMLElement;
  if (!last) return;
  const lastId = last.getAttribute("data-mid") || last.getAttribute("data-message-id") || "";

  if (!lastId) return;
  if (!messagesPrimed) {
    messagesPrimed = true;
    seen.add(lastId);
    return;
  }

  // Only the last message can be a new arrival. Mark it as seen so scrolling
  // older history into view never produces notifications.
  const isNew = !seen.has(lastId);
  seen.add(lastId);
  if (seen.size > 5000) { seen.clear(); seen.add(lastId); }
  if (!isNew || lastId === lastNotifiedMessageId) return;
  if (isOutgoingMessage(last) || isDateOrServiceBubble(last)) return;
  const preview = last.textContent?.trim();
  if (!preview) return;
  const now = Date.now();
  if (now - lastNotificationAt < 1500) return;
  lastNotificationAt = now;
  lastNotifiedMessageId = lastId;
  // A new message is a live signal: re-check the client against other agents and
  // accounts right now instead of only when the chat was opened.
  void reportPeer(true);
  ipcRenderer.send("tg:incoming-message", {
    accountId, peerId, senderName: openChatTitle() || "Telegram contact",
    messagePreview: preview.slice(0, 180), isArchived: false
  });
  void scanUnreadFromIndexedDb();
}

let _chatListScanTimer: number | null = null;
let _messageScanTimer: number | null = null;
function scheduleChatListScan(delay = 350) {
  if (_chatListScanTimer) return;
  _chatListScanTimer = window.setTimeout(() => {
    _chatListScanTimer = null;
    scanChatList();
  }, delay);
}
function scheduleMessageScan(delay = 120) {
  if (_messageScanTimer) return;
  _messageScanTimer = window.setTimeout(() => {
    _messageScanTimer = null;
    void reportPeer();
    scanNewMessages();
  }, delay);
}

function watchDom() {
  if (domWatcher) return;
  const root = document.body;
  if (!root) return;
  domWatcher = new MutationObserver((mutations) => {
    // Scroll/virtualized list updates can emit lots of mutations; keep work throttled.
    let hasAdded = false;
    let hasChar = false;
    for (const m of mutations) {
      if (m.addedNodes.length) { hasAdded = true; break; }
      if (m.type === "characterData") hasChar = true;
    }
    if (hasAdded || hasChar) {
      translateAddedNodes(mutations);
      scheduleTranslationSweep();
      scheduleMessageScan(120);
    }
    // Chat list badges/hearts don't need to react to every tiny mutation.
    scheduleChatListScan(400);
  });
  domWatcher.observe(root, { childList: true, subtree: true, characterData: true });
}

window.addEventListener("DOMContentLoaded", () => {
  detectIdentity();
  watchDom();
  scanChatList();
  setTimeout(detectIdentity, 1000);
  setTimeout(detectIdentity, 2500);
  setTimeout(scanChatList, 1500);
  setTimeout(scanChatList, 4000);
  setTimeout(() => void scanUnreadFromIndexedDb(), 2000);
});
window.addEventListener("hashchange", () => { void reportPeer(); scanChatList(); window.setTimeout(() => void scanUnreadFromIndexedDb(), 1200); });
window.addEventListener("load", () => {
  void reportPeer();
  detectIdentity();
  watchDom();
  scanChatList();
  setInterval(detectIdentity, 6000);
  setTimeout(scanChatList, 1500);
  setTimeout(scanChatList, 4000);
  setTimeout(() => void scanUnreadFromIndexedDb(), 2000);
});
ipcRenderer.on("tg:insert-text", (_event, text: string) => {
  const target = getComposer();
  if (!target) return;
  target.focus();
  document.execCommand("insertText", false, text);
});

ipcRenderer.on("tg:translation-settings", (_event, settings: any) => {
  const nextEnabled = settings?.enabled !== false;
  const nextLang = String(settings?.targetLang || "en");
  const nextOutgoingEnabled = settings?.outgoingEnabled === true;
  const nextOutgoingLang = String(settings?.outgoingLang || settings?.targetLang || "en");
  const changed = nextEnabled !== translationEnabled || nextLang !== translationLang;
  translationEnabled = nextEnabled;
  translationLang = nextLang;
  outgoingTranslateEnabled = nextOutgoingEnabled;
  outgoingTranslateLang = nextOutgoingLang;
  log("translation-settings", { enabled: translationEnabled, lang: translationLang, outgoingEnabled: outgoingTranslateEnabled, outgoingLang: outgoingTranslateLang, changed, peer: activePeer() });
  // Toggling translation off (or switching language) must remove the existing
  // overlays instead of leaving stale translations in the chat.
  if (changed) removeTranslationOverlays();
  if (translationActive()) {
    ensureTranslationStyle();
    translateOpenChatSoon();
  } else {
    translationPending.clear();
    if (translationObserver) { translationObserver.disconnect(); translationObserver = null; translationObserverRoot = null; }
  }
});

// Safety net: Telegram Web virtualises its message list, so periodically make
// sure everything on screen is translated even if a mutation was missed.
window.setInterval(() => { if (translationActive() && !document.hidden) void translateVisibleMessages(); }, 3500);

// ---- Outgoing translate-before-send with preview -----------------------------
let bypassOutgoingTranslate = false;
let outgoingPreviewEl: HTMLElement | null = null;

function getComposer(): HTMLElement | null {
  // Scope to the open conversation first: a bare [contenteditable] search can
  // hit other editable fields (caption inputs, profile editors) and then the
  // send preview reads/writes the wrong box.
  return document.querySelector<HTMLElement>(
    "#column-center .input-message-input[contenteditable='true'], #column-center #editable-message-text, .column-center .input-message-input[contenteditable='true']"
  ) || document.querySelector<HTMLElement>(".input-message-input[contenteditable='true'], #editable-message-text, [contenteditable='true']");
}
function getComposerText(el?: HTMLElement | null): string {
  const target = el || getComposer();
  if (!target) return "";
  return (target.innerText || target.textContent || "").replace(/\u00A0/g, " ").trim();
}
function setComposerText(text: string) {
  const target = getComposer();
  if (!target) return;
  target.focus();
  try {
    document.execCommand("selectAll", false);
    document.execCommand("insertText", false, text);
  } catch {
    target.textContent = text;
    target.dispatchEvent(new InputEvent("input", { bubbles: true }));
  }
  // execCommand can silently no-op in some Telegram builds; verify and fall
  // back to setting the text directly so the translated text is what sends.
  if (getComposerText(target) !== text.trim()) {
    target.textContent = text;
    target.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
  }
}
function removeOutgoingPreview() {
  outgoingPreviewEl?.remove();
  outgoingPreviewEl = null;
  window.removeEventListener("resize", positionOutgoingPreview);
  window.removeEventListener("scroll", positionOutgoingPreview, true);
}
function positionOutgoingPreview() {
  const composer = getComposer();
  if (!outgoingPreviewEl || !composer) return;
  const r = composer.getBoundingClientRect();
  const width = Math.min(560, Math.max(280, r.width));
  const left = Math.min(Math.max(8, r.left), window.innerWidth - width - 8);
  outgoingPreviewEl.style.position = "fixed";
  outgoingPreviewEl.style.left = left + "px";
  outgoingPreviewEl.style.width = width + "px";
  outgoingPreviewEl.style.bottom = (window.innerHeight - r.top + 8) + "px";
  outgoingPreviewEl.style.right = "auto";
  outgoingPreviewEl.style.zIndex = "2147483647";
}
function ensureOutgoingPreviewStyle() {
  if (document.getElementById("okscrm-outgoing-preview-style")) return;
  const style = document.createElement("style");
  style.id = "okscrm-outgoing-preview-style";
  style.textContent = `
    .okscrm-outgoing-preview {
      position: fixed;
      z-index: 2147483647;
      background: var(--surface-color, #fff);
      color: var(--primary-text-color, #000);
      border: 1px solid rgba(var(--primary-color-rgb, 51,144,236), 0.16);
      border-radius: 14px;
      box-shadow: 0 16px 40px rgba(15, 23, 42, 0.16), 0 2px 8px rgba(15,23,42,0.06);
      padding: 14px 14px 12px;
      font-size: 13px;
      max-width: 100%;
      animation: okscrm-preview-in .16s ease-out;
      box-sizing: border-box;
    }
    @keyframes okscrm-preview-in { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: translateY(0); } }
    .okscrm-outgoing-preview-head { display:flex; align-items:center; justify-content:space-between; gap:10px; margin-bottom:10px; }
    .okscrm-outgoing-preview-title {
      font-weight: 700; font-size: 13px; letter-spacing: .01em;
      display:flex; align-items:center; gap:8px;
    }
    .okscrm-outgoing-preview-badge {
      font-size: 10px; font-weight: 700; padding: 3px 8px; border-radius: 999px;
      background: rgba(var(--primary-color-rgb,51,144,236),0.10);
      color: var(--primary-color,#3390ec); text-transform: uppercase; letter-spacing: .04em;
      white-space: nowrap;
    }
    .okscrm-outgoing-preview-label {
      font-size: 10px; font-weight: 700; color: var(--secondary-text-color,#707579);
      margin: 8px 0 6px; text-transform: uppercase; letter-spacing: .06em;
    }
    .okscrm-outgoing-preview-original {
      white-space: pre-wrap; word-break: break-word; line-height: 1.45;
      color: var(--secondary-text-color,#707579); max-height: 88px; overflow: auto;
      padding: 9px 11px; background: rgba(127,127,127,0.05); border-radius: 10px;
      border: 1px solid rgba(127,127,127,0.08);
    }
    .okscrm-outgoing-preview-text {
      width: 100%; min-height: 84px; max-height: 220px; resize: vertical; border-radius: 10px;
      border: 1px solid rgba(var(--primary-color-rgb,51,144,236),0.28);
      background: var(--surface-color,#fff); color: var(--primary-text-color,#000);
      padding: 10px 12px; font: inherit; line-height: 1.45; outline: none; box-sizing: border-box;
      transition: border-color .15s ease, box-shadow .15s ease;
    }
    .okscrm-outgoing-preview-text:focus {
      border-color: var(--primary-color,#3390ec);
      box-shadow: 0 0 0 3px rgba(var(--primary-color-rgb,51,144,236),0.10);
    }
    .okscrm-outgoing-preview-text[disabled] {
      opacity: 0.9;
      background: rgba(127,127,127,0.03);
    }
    .okscrm-outgoing-preview-loading {
      border: 1px solid rgba(var(--primary-color-rgb,51,144,236),0.18);
      background: rgba(var(--primary-color-rgb,51,144,236),0.04);
      border-radius: 10px;
      padding: 14px 12px;
      min-height: 84px;
      box-sizing: border-box;
    }
    .okscrm-outgoing-preview-skeleton { display:flex; flex-direction:column; gap:10px; }
    .okscrm-outgoing-preview-skeleton span {
      display:block; height: 10px; border-radius: 999px;
      width: 92%;
      background: rgba(var(--primary-color-rgb,51,144,236),0.13);
      animation: okscrm-skel 1.2s ease-in-out infinite;
    }
    @keyframes okscrm-skel { 0%,100% { opacity: .35; } 50% { opacity: .9; } }
    .okscrm-outgoing-preview-skeleton span:nth-child(2) { animation-delay: .12s; width: 74%; }
    .okscrm-outgoing-preview-skeleton span:nth-child(3) { animation-delay: .24s; width: 52%; }
    .okscrm-outgoing-preview-loading-meta {
      margin-top: 14px; display:flex; align-items:center; gap:8px;
      font-size: 12px; color: var(--secondary-text-color,#707579);
    }
    .okscrm-outgoing-preview-loading-dot {
      width: 8px; height: 8px; border-radius: 50%;
      background: var(--primary-color,#3390ec);
      box-shadow: 0 0 0 4px rgba(var(--primary-color-rgb,51,144,236),0.10);
      animation: okscrm-pulse 1s ease-in-out infinite;
      flex: 0 0 auto;
    }
    @keyframes okscrm-pulse { 0%,100% { transform: scale(.85); opacity: .45; } 50% { transform: scale(1); opacity: 1; } }
    .okscrm-outgoing-preview-loading-text { letter-spacing: .01em; }
    .okscrm-outgoing-preview-actions { display: flex; gap: 8px; justify-content: flex-end; margin-top: 12px; }
    .okscrm-outgoing-preview-btn {
      border: 0; border-radius: 10px; padding: 9px 14px; font: inherit; font-size: 12px; font-weight: 700; cursor: pointer;
      transition: transform .06s ease, opacity .15s ease, background .15s ease, filter .15s ease;
      min-height: 36px;
    }
    .okscrm-outgoing-preview-btn:active:not(:disabled) { transform: translateY(1px); }
    .okscrm-outgoing-preview-btn.cancel { background: rgba(127,127,127,0.10); color: inherit; }
    .okscrm-outgoing-preview-btn.cancel:hover:not(:disabled) { background: rgba(127,127,127,0.16); }
    .okscrm-outgoing-preview-btn.send {
      background: var(--primary-color, #3390ec); color: #fff;
      box-shadow: 0 4px 12px rgba(var(--primary-color-rgb,51,144,236),0.24);
      min-width: 132px;
    }
    .okscrm-outgoing-preview-btn.send:hover:not(:disabled) { filter: brightness(0.97); }
    .okscrm-outgoing-preview-btn:disabled { opacity: 0.65; cursor: default; box-shadow: none; }
    .okscrm-outgoing-preview-status {
      margin-top: 10px; font-size: 12px; color: var(--secondary-text-color,#707579); min-height: 16px;
      display: flex; align-items: center; gap: 8px;
    }
    .okscrm-outgoing-preview-status.loading { color: var(--secondary-text-color,#707579); }
    .okscrm-outgoing-preview-status.loading::before,
    .okscrm-outgoing-preview-status.sending::before {
      content: ""; width: 14px; height: 14px; border-radius: 50%;
      border: 2px solid rgba(var(--primary-color-rgb,51,144,236),0.18);
      border-top-color: var(--primary-color,#3390ec);
      animation: okscrm-spin 0.8s linear infinite; flex: 0 0 auto;
    }
    .okscrm-outgoing-preview-status.sending { color: var(--primary-color,#3390ec); font-weight: 500; }
    @keyframes okscrm-spin { to { transform: rotate(360deg); } }
    .okscrm-outgoing-preview-status.error { color: #b45309; }
    .okscrm-outgoing-preview-status.ready { color: #059669; }
  `;
  document.head.appendChild(style);
}
function findComposerContainer(): HTMLElement | null {
  const composer = getComposer();
  if (!composer) return null;
  return composer.closest<HTMLElement>(".chat-input, .chat-input-container, .rows-wrapper-wrapper, .chat-input-main, .input-message-container, #column-center .composer, .column-center .composer") 
    || composer.parentElement as HTMLElement | null;
}
function triggerRealSend(): Promise<boolean> {
  // Telegram swaps the mic button for the send button only after it processes
  // the input event, so poll briefly instead of assuming .btn-send exists.
  return new Promise((resolve) => {
    const started = Date.now();
    const finish = (ok: boolean) => resolve(ok);
    const composerAtStart = getComposer();
    const trySend = () => {
      // If composer cleared meanwhile, Telegram already sent it.
      if (composerAtStart && getComposerText(composerAtStart).length === 0) {
        finish(true);
        return;
      }
      const sendBtn = document.querySelector<HTMLElement>("button.btn-send, .btn-send.send, .chat-input .btn-send, .btn-send");
      if (sendBtn && !sendBtn.classList.contains("is-hidden") && !sendBtn.hasAttribute("disabled")) {
        sendBtn.click();
        // Give Telegram a moment to process the click.
        window.setTimeout(() => finish(true), 120);
        return;
      }
      if (Date.now() - started < 1600) {
        window.setTimeout(trySend, 80);
        return;
      }
      const composer = getComposer();
      if (composer) {
        composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
        window.setTimeout(() => finish(true), 120);
        return;
      }
      finish(false);
    };
    trySend();
  });
}
async function showOutgoingPreview(original: string) {
  removeOutgoingPreview();
  ensureOutgoingPreviewStyle();
  const composer = getComposer();
  if (!composer) { log("outgoing-preview-no-composer"); return; }

  const wrap = document.createElement("div");
  wrap.className = "okscrm-outgoing-preview";

  const head = document.createElement("div");
  head.className = "okscrm-outgoing-preview-head";
  const title = document.createElement("div");
  title.className = "okscrm-outgoing-preview-title";
  title.textContent = "Translate before send";
  const badge = document.createElement("div");
  badge.className = "okscrm-outgoing-preview-badge";
  badge.textContent = outgoingTranslateLang.toUpperCase();
  head.append(title, badge);

  const origLabel = document.createElement("div");
  origLabel.className = "okscrm-outgoing-preview-label";
  origLabel.textContent = "Original";
  const orig = document.createElement("div");
  orig.className = "okscrm-outgoing-preview-original";
  orig.textContent = original;

  const trLabel = document.createElement("div");
  trLabel.className = "okscrm-outgoing-preview-label";
  trLabel.textContent = "Translation";

  const loadingShell = document.createElement("div");
  loadingShell.className = "okscrm-outgoing-preview-loading";
  loadingShell.innerHTML = `
    <div class="okscrm-outgoing-preview-skeleton">
      <span></span>
      <span></span>
      <span></span>
    </div>
    <div class="okscrm-outgoing-preview-loading-meta">
      <span class="okscrm-outgoing-preview-loading-dot"></span>
      <span class="okscrm-outgoing-preview-loading-text">Translating message...</span>
    </div>
  `;

  const ta = document.createElement("textarea");
  ta.className = "okscrm-outgoing-preview-text";
  ta.value = "";
  ta.placeholder = "Translation will appear here...";
  ta.disabled = true;
  ta.style.display = "none";

  const status = document.createElement("div");
  status.className = "okscrm-outgoing-preview-status";
  status.textContent = "";

  const actions = document.createElement("div");
  actions.className = "okscrm-outgoing-preview-actions";
  const cancelBtn = document.createElement("button");
  cancelBtn.className = "okscrm-outgoing-preview-btn cancel";
  cancelBtn.type = "button";
  cancelBtn.textContent = "Cancel";
  const sendBtn = document.createElement("button");
  sendBtn.className = "okscrm-outgoing-preview-btn send";
  sendBtn.type = "button";
  sendBtn.textContent = "Send translated";
  sendBtn.disabled = true;
  actions.append(cancelBtn, sendBtn);
  wrap.append(head, origLabel, orig, trLabel, loadingShell, ta, status, actions);
  (document.body || document.documentElement).appendChild(wrap);
  outgoingPreviewEl = wrap;
  positionOutgoingPreview();
  window.addEventListener("resize", positionOutgoingPreview);
  window.addEventListener("scroll", positionOutgoingPreview, true);
  log("outgoing-preview-shown", { lang: outgoingTranslateLang, len: original.length });

  const autoSize = () => {
    ta.style.height = "auto";
    ta.style.height = Math.min(220, Math.max(84, ta.scrollHeight)) + "px";
  };

  let isSending = false;
  let sendLabel = "Send translated";
  const setSendingState = (sending: boolean) => {
    isSending = sending;
    cancelBtn.disabled = sending;
    sendBtn.disabled = sending;
    ta.disabled = sending;
    sendBtn.textContent = sending ? "Sending..." : sendLabel;
    status.className = "okscrm-outgoing-preview-status " + (sending ? "sending" : "ready");
    status.textContent = sending ? "Sending message..." : "Ready to send. You can edit before sending.";
  };

  cancelBtn.onclick = () => { if (isSending) return; removeOutgoingPreview(); getComposer()?.focus(); };
  const doSend = async () => {
    const text = ta.value.trim();
    if (!text || isSending) return;
    setSendingState(true);
    bypassOutgoingTranslate = true;
    setComposerText(text);
    try {
      // Small delay so Telegram processes the inserted text before we trigger send.
      await new Promise((r) => window.setTimeout(r, 60));
      const ok = await triggerRealSend();
      if (outgoingPreviewEl !== wrap) return;
      if (!ok) {
        bypassOutgoingTranslate = false;
        isSending = false;
        cancelBtn.disabled = false;
        sendBtn.disabled = false;
        ta.disabled = false;
        sendBtn.textContent = sendLabel;
        status.className = "okscrm-outgoing-preview-status error";
        status.textContent = "Could not trigger send. Try again.";
        return;
      }
      removeOutgoingPreview();
    } finally {
      window.setTimeout(() => { bypassOutgoingTranslate = false; }, 2500);
    }
  };
  sendBtn.onclick = () => { void doSend(); };
  // Enter (without Shift) in the preview sends, like the composer itself.
  ta.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !sendBtn.disabled && !isSending) {
      e.preventDefault();
      void doSend();
    }
  });
  ta.addEventListener("input", autoSize);

  try {
    const result = await requestTranslation(original, outgoingTranslateLang, true);
    const translated = result.text;
    if (outgoingPreviewEl !== wrap) return;
    if (!translated) {
      loadingShell.style.display = "none";
      ta.style.display = "block";
      ta.disabled = false;
      ta.value = original;
      ta.placeholder = "Edit message...";
      sendBtn.disabled = false;
      sendLabel = "Send original";
      sendBtn.textContent = sendLabel;
      status.className = "okscrm-outgoing-preview-status error";
      status.textContent = result.error ? `Translation failed: ${result.error}` : "Translation failed. You can send the original message.";
      autoSize();
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
      return;
    }
    loadingShell.style.display = "none";
    ta.style.display = "block";
    ta.disabled = false;
    ta.value = translated;
    sendBtn.disabled = false;
    status.className = "okscrm-outgoing-preview-status ready";
    status.textContent = "Ready to send. You can edit before sending.";
    autoSize();
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  } catch (e: any) {
    if (outgoingPreviewEl !== wrap) return;
    loadingShell.style.display = "none";
    ta.style.display = "block";
    ta.disabled = false;
    ta.value = original;
    ta.placeholder = "Edit message...";
    sendBtn.disabled = false;
    sendLabel = "Send original";
    sendBtn.textContent = sendLabel;
    status.className = "okscrm-outgoing-preview-status error";
    status.textContent = `Translation error: ${String(e?.message || e || "Unknown error")}`;
    autoSize();
  }
}

async function maybeInterceptOutgoingSend(e?: Event): Promise<boolean> {
  if (!outgoingTranslateEnabled || bypassOutgoingTranslate) return false;
  if (outgoingPreviewEl) { e?.preventDefault?.(); e?.stopImmediatePropagation?.(); return true; }
  const composer = getComposer();
  if (!composer) return false;
  const text = getComposerText(composer);
  if (!text) return false;
  e?.preventDefault?.();
  e?.stopImmediatePropagation?.();
  log("outgoing-intercept", { len: text.length, lang: outgoingTranslateLang });
  void showOutgoingPreview(text);
  return true;
}

document.addEventListener("keydown", (e) => {
  if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
  const composer = getComposer();
  if (!composer) return;
  const target = e.target as Node | null;
  if (!target || (target !== composer && !composer.contains(target as Node))) return;
  void maybeInterceptOutgoingSend(e);
}, true);

document.addEventListener("click", (e) => {
  const target = e.target as HTMLElement | null;
  if (!target) return;
  const sendBtn = target.closest(".btn-send, button.btn-send");
  if (!sendBtn) return;
  void maybeInterceptOutgoingSend(e);
}, true);

// Delegated hover fallback: works even if Telegram re-renders the marker node.
document.addEventListener("mousemove", (event) => {
  lastPointerX = event.clientX;
  lastPointerY = event.clientY;
}, true);
function handleDuplicateMarkerHover(event: MouseEvent) {
  const target = (event.target as HTMLElement | null)?.closest?.(".okscrm-heart-marker, .okscrm-dup-badge") as HTMLElement | null;
  if (!target) return;
  const peerId = peerIdForElement(target);
  if (!peerId || !duplicatePeers[peerId]) return;
  showDuplicatePopup(peerId, target, false);
}
document.addEventListener("mouseover", handleDuplicateMarkerHover, true);
// Some Telegram builds re-render on pointer events without a fresh mouseover.
document.addEventListener("pointerover", handleDuplicateMarkerHover as EventListener, true);
document.addEventListener("mouseout", (event) => {
  const target = (event.target as HTMLElement | null)?.closest?.(".okscrm-heart-marker, .okscrm-dup-badge") as HTMLElement | null;
  if (!target) return;
  const related = event.relatedTarget as Node | null;
  if (related && (target.contains(related) || dupPopup?.contains(related))) return;
  scheduleDuplicatePopupClose(200);
}, true);

// ---- Realtime duplicate badges in this account's chat list -------------------
// The CRM tells us which chats belong to a client already worked by another
// agent or another Telegram account; we mark those rows right in Telegram.
type DuplicatePeerInfo = {
  kind: string;
  agentName: string;
  accountLabels: string[];
  accounts?: { accountId?: string; label: string; telegramUsername?: string; phoneNumber?: string }[];
  clientName?: string;
  clientUsername?: string;
};
let duplicatePeers: Record<string, DuplicatePeerInfo> = {};
let registeredPeerIds = new Set<string>();
let hasRegisteredPeerInfo = false;
let lastChatListKey = "";
let lastChatListCheapKey = "";
let chatListTimer: number | null = null;
let lastDbChatListKey = "";
let dbScanTimer: number | null = null;
let dbScanInFlight = false;
let dbScanRetry = 0;

type IndexedDbPeer = {
  telegramUserId: string;
  telegramUsername: string;
  phoneNumber: string;
  clientName: string;
};

const SYSTEM_UIDS = new Set([777000, 42777, 333000]);

function ensureBadgeStyle() {
  if (document.getElementById("okscrm-dup-style")) return;
  const style = document.createElement("style");
  style.id = "okscrm-dup-style";
  style.textContent = `
    .okscrm-dup-badge { display: inline-block; margin-left: 6px; padding: 1px 6px; border-radius: 8px; font-size: 10px; font-weight: 700; letter-spacing: .03em; color: #fff; background: #ef4444; vertical-align: middle; flex: none; cursor: pointer; pointer-events: auto !important; position: relative; z-index: 5; }
    .okscrm-dup-badge.okscrm-dup-same { background: #f59e0b; }
    .okscrm-heart-marker { display: inline-block; margin-left: 2px; padding: 2px 4px; border-radius: 6px; font-size: 13px; line-height: 1; vertical-align: middle; flex: none; cursor: pointer; transition: background .12s ease; pointer-events: auto !important; position: relative; z-index: 5; }
    .okscrm-heart-marker:hover { background: rgba(255,45,85,0.12); }
    .okscrm-dup-pop { position: fixed; z-index: 2147483647; width: 306px; max-width: calc(100vw - 16px); background: #0d0f14; color: #e8ecf4; border: 1px solid rgba(255,255,255,.16); border-radius: 12px; padding: 12px 14px; box-shadow: 0 12px 32px rgba(0,0,0,.5); font: 12px/1.45 system-ui,sans-serif; }
    .okscrm-dup-pop-title { font-size: 13px; font-weight: 700; color: #ff6b81; margin-bottom: 6px; }
    .okscrm-dup-pop-row { display: flex; gap: 8px; margin-top: 4px; }
    .okscrm-dup-pop-k { color: #8b93a7; flex: none; min-width: 86px; }
    .okscrm-dup-pop-v { color: #e8ecf4; word-break: break-word; }
    .okscrm-dup-pop-hint { margin-top: 8px; color: #aab2c5; font-size: 11px; }
  `;
  document.head.appendChild(style);
}

function chatListRows(): HTMLElement[] {
  const selectors = [
    ".chatlist-chat[data-peer-id]",
    "a.chatlist-chat[data-peer-id]",
    ".chat-list .ListItem[data-peer-id]",
    ".chatlist .ListItem[data-peer-id]",
    ".ChatList .ListItem[data-peer-id]",
    "[data-peer-id].ListItem"
  ];
  const rows = Array.from(document.querySelectorAll<HTMLElement>(selectors.join(", ")));
  const filtered = rows.filter((row) => /^\d+$/.test(row.getAttribute("data-peer-id") || ""));
  if (filtered.length) return filtered;
  return Array.from(document.querySelectorAll<HTMLElement>("#column-left [data-peer-id], .left-column [data-peer-id]"))
    .filter((row) => /^\d+$/.test(row.getAttribute("data-peer-id") || ""))
    .filter((row) => !!row.querySelector(".peer-title, .user-title, .dialog-title, .fullName, .title, h3"));
}

function chatRowTitle(row: HTMLElement): HTMLElement {
  return row.querySelector<HTMLElement>(
    ".dialog-title .user-title, .dialog-title .peer-title, .dialog-title, .user-title, .peer-title, .fullName, .info .title, .ListItem-button .title, h3"
  ) ?? row;
}

function peerIdForElement(el: HTMLElement): string {
  const row = el.closest<HTMLElement>("[data-peer-id]");
  const raw = row?.getAttribute("data-peer-id") || "";
  return /^\d+$/.test(raw) ? raw : "";
}

function updateHeartStatus(duplicateCount: number, matched: number, hasInfo: boolean) {
  if (!document.body) return;
  const text = `CRM ❤ duplicates ${matched}/${duplicateCount}${hasInfo ? "" : " (no data)"}`;
  const hint = `Duplicate clients known: ${duplicateCount}; shown in this chat list: ${matched}`;
  let el = document.getElementById("okscrm-heart-status");
  if (!el) {
    el = document.createElement("div");
    el.id = "okscrm-heart-status";
    el.style.cssText = "position:fixed;bottom:8px;left:8px;z-index:2147483647;font:11px/1.3 system-ui,sans-serif;color:#ff2d55;background:rgba(0,0,0,.55);padding:3px 7px;border-radius:8px;pointer-events:none;";
    document.body.appendChild(el);
  } else if (el.textContent === text && el.getAttribute("title") === hint) {
    // This element lives inside the <body> subtree watched by the chat-list
    // MutationObserver. Writing the same value still creates a mutation record,
    // which re-triggers scanChatList -> applyHeartMarkers and starves the
    // renderer, so the page never finishes loading (Telegram "did not open").
    // Only write on real changes.
    return;
  }
  el.textContent = text;
  el.setAttribute("title", hint);
}

function describeAccountRef(a: { label?: string; telegramUsername?: string; phoneNumber?: string } | null | undefined): string {
  const label = (a?.label || "").trim() || "another account";
  const username = (a?.telegramUsername || "").trim().replace(/^@/, "");
  if (username) return `${label} (@${username})`;
  if (a?.phoneNumber) return `${label} (${a.phoneNumber})`;
  return label;
}

function duplicateAccountText(info: DuplicatePeerInfo): string {
  if (info.accounts?.length) return info.accounts.map((a) => describeAccountRef(a)).join(", ");
  return (info.accountLabels || []).join(", ");
}

function duplicateTitleFor(peerId: string): string {
  const info = duplicatePeers[peerId];
  if (!info) return "Duplicate client";
  const accounts = duplicateAccountText(info);
  const count = info.accounts?.length ?? info.accountLabels.length;
  return info.kind === "SAME_AGENT_OTHER_ACCOUNT"
    ? `Duplicate client — already contacted from your other account${count > 1 ? "s" : ""}: ${accounts}`
    : `Duplicate client — already claimed by ${info.agentName}${accounts ? ` (${accounts})` : ""}`;
}

let dupPopup: HTMLElement | null = null;
let dupPopupPeerId = "";
let dupPopupDown: ((event: MouseEvent) => void) | null = null;
let dupPopupKey: ((event: KeyboardEvent) => void) | null = null;
let dupPopupHoverTimer: number | null = null;
let dupPopupPinned = false;
let lastPointerX = 0;
let lastPointerY = 0;

// Telegram re-renders chat rows while the pointer sits still. That detaches the
// old badge/heart and fires mouseout, which used to close the popup instantly.
// Before closing, check what is actually under the pointer now.
function pointerStillOnDuplicate(peerId: string): boolean {
  if (!peerId) return false;
  let el: HTMLElement | null = null;
  try { el = document.elementFromPoint(lastPointerX, lastPointerY) as HTMLElement | null; } catch { return false; }
  if (!el) return false;
  if (dupPopup?.contains(el)) return true;
  const marker = el.closest?.(".okscrm-heart-marker, .okscrm-dup-badge") as HTMLElement | null;
  if (marker && peerIdForElement(marker) === peerId) return true;
  const row = el.closest?.("[data-peer-id]") as HTMLElement | null;
  return !!row && (row.getAttribute("data-peer-id") || "") === peerId;
}

function cancelDuplicatePopupClose() {
  if (dupPopupHoverTimer) { window.clearTimeout(dupPopupHoverTimer); dupPopupHoverTimer = null; }
}
function scheduleDuplicatePopupClose(delay = 140) {
  cancelDuplicatePopupClose();
  if (dupPopupPinned) return;
  dupPopupHoverTimer = window.setTimeout(() => {
    dupPopupHoverTimer = null;
    if (dupPopupPinned) return;
    if (pointerStillOnDuplicate(dupPopupPeerId)) return;
    closeDuplicatePopup();
  }, delay);
}

function closeDuplicatePopup(force = false) {
  if (!force && dupPopupPinned) return;
  cancelDuplicatePopupClose();
  if (dupPopupDown) document.removeEventListener("mousedown", dupPopupDown, true);
  if (dupPopupKey) document.removeEventListener("keydown", dupPopupKey, true);
  dupPopup?.remove();
  dupPopup = null;
  dupPopupPeerId = "";
  dupPopupDown = null;
  dupPopupKey = null;
  dupPopupPinned = false;
}

function duplicatePopupRow(parent: HTMLElement, key: string, value: string) {
  const row = document.createElement("div");
  row.className = "okscrm-dup-pop-row";
  const k = document.createElement("span");
  k.className = "okscrm-dup-pop-k";
  k.textContent = key;
  const v = document.createElement("span");
  v.className = "okscrm-dup-pop-v";
  v.textContent = value;
  row.append(k, v);
  parent.appendChild(row);
}

// Clicking the ❤ / badge opens this popup in the Telegram window. It shows the
// Telegram @username of the account the client was already contacted from.
// Hovering/clicking the red heart or badge shows who claimed the client and from which account.
function showDuplicatePopup(peerId: string, anchor: HTMLElement, pinned = false) {
  const info = duplicatePeers[peerId];
  if (!info) return;
  if (dupPopup && dupPopupPeerId === peerId) {
    if (pinned) dupPopupPinned = true;
    cancelDuplicatePopupClose();
    return;
  }
  closeDuplicatePopup(true);
  ensureBadgeStyle();
  dupPopupPinned = pinned;

  const pop = document.createElement("div");
  pop.className = "okscrm-dup-pop";
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-label", "Duplicate client details");
  pop.addEventListener("mouseenter", () => cancelDuplicatePopupClose());
  pop.addEventListener("mouseleave", () => scheduleDuplicatePopupClose(160));

  const title = document.createElement("div");
  title.className = "okscrm-dup-pop-title";
  title.textContent = info.kind === "SAME_AGENT_OTHER_ACCOUNT"
    ? "Duplicate client in your other account"
    : "Duplicate client";
  pop.appendChild(title);

  const clientName = (info.clientName || "").trim();
  const clientUsername = (info.clientUsername || "").trim().replace(/^@/, "");
  if (clientName || clientUsername) {
    duplicatePopupRow(pop, "Client", [clientName, clientUsername ? `@${clientUsername}` : ""].filter(Boolean).join(" · "));
  }
  if (info.agentName) duplicatePopupRow(pop, "Claimed by", info.agentName);
  duplicatePopupRow(pop, "Account", duplicateAccountText(info) || "Another account");

  const hint = document.createElement("div");
  hint.className = "okscrm-dup-pop-hint";
  hint.textContent = "This client is already claimed on another Telegram account.";
  pop.appendChild(hint);

  document.body.appendChild(pop);

  const rect = anchor.getBoundingClientRect();
  const width = pop.offsetWidth || 306;
  const height = pop.offsetHeight || 140;
  let left = rect.right + 10;
  if (left + width > window.innerWidth - 8) left = Math.max(8, rect.left - width - 10);
  let top = rect.top;
  if (top + height > window.innerHeight - 8) top = Math.max(8, window.innerHeight - height - 8);
  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;

  dupPopup = pop;
  dupPopupPeerId = peerId;
  const down = (event: MouseEvent) => {
    if (!dupPopup) return;
    const target = event.target as Node;
    if (!dupPopup.contains(target) && !anchor.contains(target)) closeDuplicatePopup(true);
  };
  const key = (event: KeyboardEvent) => {
    if (event.key === "Escape") closeDuplicatePopup(true);
  };
  dupPopupDown = down;
  dupPopupKey = key;
  // Defer so the click that opened the popup does not immediately close it.
  window.setTimeout(() => {
    if (!dupPopup) return;
    document.addEventListener("mousedown", down, true);
    document.addEventListener("keydown", key, true);
  }, 0);
}

function applyHeartMarkers() {
  const rows = chatListRows();
  const directTitles = Array.from(document.querySelectorAll<HTMLElement>(
    "#column-left .chatlist-chat[data-peer-id] .dialog-title, #column-left .chatlist-chat[data-peer-id] .user-title, #column-left .chatlist-chat[data-peer-id] .peer-title, " +
    ".chatlist .chatlist-chat .dialog-title, .chatlist .chatlist-chat .user-title, .chatlist .chatlist-chat .peer-title, " +
    ".chat-list .ListItem .fullName, .ChatList .ListItem .fullName, .chat-list .ListItem .title h3, .chat-list .ListItem .peer-title, " +
    "#column-left .ListItem .fullName, #column-left .ListItem .peer-title, #column-left .ListItem .title, " +
    "#column-left [data-peer-id] .peer-title, #column-left [data-peer-id] .user-title, #column-left [data-peer-id] .dialog-title, #column-left [data-peer-id] .fullName"
  ));
  const broadTitles = Array.from(document.querySelectorAll<HTMLElement>(
    "#column-left .peer-title, #column-left .user-title, #column-left .dialog-title, #column-left .fullName"
  )).filter((el) => !!el.closest("[data-peer-id], .chatlist-chat, .ListItem, .chat-list, .chatlist"));
  const targets = new Set<HTMLElement>();
  for (const row of rows) targets.add(chatRowTitle(row));
  for (const title of directTitles) targets.add(title);
  for (const title of broadTitles) targets.add(title);
  const filteredTargets = Array.from(targets).filter((title, _i, arr) => !arr.some((other) => other !== title && other.contains(title)));
  if (filteredTargets.length) ensureBadgeStyle();

  let added = 0;
  let removed = 0;
  for (const title of filteredTargets) {
    const existing = Array.from(title.querySelectorAll<HTMLElement>(".okscrm-heart-marker"));
    const peerId = peerIdForElement(title);
    // The red heart marks a DUPLICATE client: the same Telegram user id /
    // username / phone already worked by another agent or by another
    // Telegram account of this agent.
    const shouldShow = !!peerId && !!duplicatePeers[peerId];

    if (!shouldShow) {
      if (existing.length) { existing.forEach((el) => el.remove()); removed += existing.length; }
      continue;
    }

    for (let i = 1; i < existing.length; i++) { existing[i].remove(); removed += 1; }
    const bindHeart = (el: HTMLElement) => {
      el.title = duplicateTitleFor(peerId);
      el.onclick = (event) => { event.preventDefault(); event.stopPropagation(); showDuplicatePopup(peerId, el, true); };
      el.onmouseenter = () => showDuplicatePopup(peerId, el, false);
      el.onmouseleave = () => scheduleDuplicatePopupClose(160);
    };
    if (existing.length > 0) {
      bindHeart(existing[0]);
      for (let i = 1; i < existing.length; i += 1) existing[i].remove();
      continue;
    }
    const heart = document.createElement("span");
    heart.className = "okscrm-heart-marker";
    heart.textContent = "\u2764";
    heart.style.color = "#ff2d55";
    heart.style.display = "inline-block";
    bindHeart(heart);
    title.appendChild(heart);
    added += 1;
  }

  for (const heart of Array.from(document.querySelectorAll<HTMLElement>(".okscrm-heart-marker"))) {
    const pid = peerIdForElement(heart);
    const ok = !!pid && !!duplicatePeers[pid];
    if (!ok) { heart.remove(); removed += 1; }
  }

  const duplicateCount = Object.keys(duplicatePeers).length;
  const matched = filteredTargets.filter((title) => {
    const pid = peerIdForElement(title);
    return !!pid && !!duplicatePeers[pid];
  }).length;
  updateHeartStatus(duplicateCount, matched, hasRegisteredPeerInfo);
  if (added > 0 || removed > 0) log("heart-markers-sync", { added, removed, targets: filteredTargets.length, duplicates: duplicateCount, matched, hasInfo: hasRegisteredPeerInfo });
}

function applyDuplicateBadges() {
  const rows = chatListRows();
  if (rows.length) ensureBadgeStyle();
  if (dupPopup && dupPopupPeerId && !duplicatePeers[dupPopupPeerId]) closeDuplicatePopup();
  for (const row of rows) {
    const id = row.getAttribute("data-peer-id") || "";
    const info = duplicatePeers[id];
    const existing = row.querySelector<HTMLElement>(".okscrm-dup-badge");
    if (!info) { existing?.remove(); continue; }
    const sameAgent = info.kind === "SAME_AGENT_OTHER_ACCOUNT";
    const text = sameAgent ? "DUP" : "TAKEN";
    const title = duplicateTitleFor(id);
    const bindBadge = (el: HTMLElement) => {
      el.className = `okscrm-dup-badge${sameAgent ? " okscrm-dup-same" : ""}`;
      el.textContent = text;
      el.title = title;
      el.onclick = (event) => { event.preventDefault(); event.stopPropagation(); showDuplicatePopup(id, el, true); };
      el.onmouseenter = () => showDuplicatePopup(id, el, false);
      el.onmouseleave = () => scheduleDuplicatePopupClose(160);
    };
    if (existing) {
      bindBadge(existing);
      continue;
    }
    const badge = document.createElement("span");
    bindBadge(badge);
    chatRowTitle(row).appendChild(badge);
  }
  applyHeartMarkers();
}

function getSelfUidForDb(): string {
  const ownId = getOwnUserId();
  if (ownId) return ownId;
  try {
    if (window.location.pathname.startsWith("/a")) {
      const globalState = JSON.parse(localStorage.getItem("tt-global-state") || "{}");
      const id = Number(globalState?.currentUserId);
      return Number.isFinite(id) && id > 0 ? String(id) : "";
    }
    const auth = JSON.parse(localStorage.getItem("user_auth") || "{}");
    const id = Number(auth?.id);
    return Number.isFinite(id) && id > 0 ? String(id) : "";
  } catch {
    return "";
  }
}

async function extractPrivateContactsFromIndexedDB(): Promise<{ selfUid: string; users: IndexedDbPeer[] }> {
  const selfUid = getSelfUidForDb();
  if (!selfUid) return { selfUid: "", users: [] };
  const isWebA = window.location.pathname.startsWith("/a");
  const unique = new Map<string, IndexedDbPeer>();

  if (isWebA) {
    const db = await openDb("tt-data");
    if (db) {
      try {
        const users = db.objectStoreNames.contains("users") ? await readAll(db, "users") : [];
        for (const raw of users) {
          const u = raw?.user ?? raw;
          const uid = extractId(u?.id);
          if (!uid || uid === selfUid || SYSTEM_UIDS.has(Number(uid))) continue;
          const isBot = u?.type === "userTypeBot" || u?.isBot || u?.pFlags?.bot || u?.bot;
          if (isBot) continue;
          const usernameRaw = u?.usernames?.[0]?.username ?? u?.username ?? "";
          const username = typeof usernameRaw === "string" ? usernameRaw.trim().replace(/^@/, "") : "";
          const firstName = String(u?.firstName ?? u?.first_name ?? "").trim();
          const lastName = String(u?.lastName ?? u?.last_name ?? "").trim();
          const phoneRaw = u?.phoneNumber ?? u?.phone ?? "";
          const phone = phoneRaw ? (String(phoneRaw).startsWith("+") ? String(phoneRaw) : `+${String(phoneRaw)}`) : "";
          const clientName = [firstName, lastName].filter(Boolean).join(" ").trim() || username || uid;
          unique.set(uid, { telegramUserId: uid, telegramUsername: username, phoneNumber: phone, clientName: clientName.slice(0, 160) });
        }
      } finally {
        try { db.close(); } catch {}
      }
    }
  } else {
    const dbNames = await listTwebDatabases();
    for (const dbName of dbNames) {
      const db = await openDb(dbName);
      if (!db) continue;
      try {
        const hasUsers = db.objectStoreNames.contains("users");
        if (!hasUsers) continue;
        const dialogs = db.objectStoreNames.contains("dialogs") ? await readAll(db, "dialogs") : [];
        const activePeerIds = new Set<string>();
        for (const d of dialogs) {
          const peerId = Number(d?.peerId ?? d?.peer?.id ?? d?.id);
          if (Number.isFinite(peerId) && peerId > 0) activePeerIds.add(String(peerId));
        }
        // Only the dialog participants matter. Reading ~hundreds of records by
        // id is much cheaper than copying an account's entire user store every
        // 30 seconds; very large lists still use getAll.
        let users = activePeerIds.size > 0 && activePeerIds.size <= 2000
          ? await readManyById(db, "users", Array.from(activePeerIds))
          : await readAll(db, "users");
        if (activePeerIds.size > 0 && users.length === 0) users = await readAll(db, "users");
        for (const raw of users) {
          const u = raw?.user ?? raw;
          const uid = extractId(u?.id);
          if (!uid || uid === selfUid || SYSTEM_UIDS.has(Number(uid))) continue;
          const isBot = u?.pFlags?.bot || u?.bot || u?.isBot || u?.type === "userTypeBot";
          if (isBot) continue;
          if (activePeerIds.size > 0 && !activePeerIds.has(uid)) continue;
          const usernameRaw = u?.username ?? u?.usernames?.[0]?.username ?? u?.usernames?.[0] ?? "";
          const username = typeof usernameRaw === "string" ? usernameRaw.trim().replace(/^@/, "") : "";
          const firstName = String(u?.first_name ?? u?.firstName ?? "").trim();
          const lastName = String(u?.last_name ?? u?.lastName ?? "").trim();
          const phoneRaw = u?.phone ?? u?.phoneNumber ?? "";
          const phone = phoneRaw ? (String(phoneRaw).startsWith("+") ? String(phoneRaw) : `+${String(phoneRaw)}`) : "";
          const clientName = [firstName, lastName].filter(Boolean).join(" ").trim() || username || uid;
          unique.set(uid, { telegramUserId: uid, telegramUsername: username, phoneNumber: phone, clientName: clientName.slice(0, 160) });
        }
      } finally {
        try { db.close(); } catch {}
      }
    }
  }

  return { selfUid, users: Array.from(unique.values()) };
}

function sendChatListPeers(peers: IndexedDbPeer[], force = false) {
  const cleaned = peers
    .filter((p) => /^\d+$/.test(String(p.telegramUserId || "")))
    .map((p) => ({
      telegramUserId: String(p.telegramUserId),
      telegramUsername: String(p.telegramUsername || "").slice(0, 64),
      phoneNumber: String(p.phoneNumber || "").slice(0, 40),
      clientName: String(p.clientName || p.telegramUserId).slice(0, 160)
    }));
  if (!cleaned.length) return;
  const key = cleaned.map((p) => p.telegramUserId).join(",");
  if (!force && key === lastDbChatListKey) return;
  lastDbChatListKey = key;
  for (let i = 0; i < cleaned.length; i += 300) {
    const batch = cleaned.slice(i, i + 300);
    ipcRenderer.send("tg:chatlist-peers", {
      accountId,
      peerIds: batch.map((p) => p.telegramUserId),
      peers: batch
    });
  }
  log("db-chatlist-scan", { total: cleaned.length, batches: Math.ceil(cleaned.length / 300) });
}

async function scanChatListFromIndexedDB(force = false) {
  if (dbScanInFlight) return;
  dbScanInFlight = true;
  try {
    const { selfUid, users } = await extractPrivateContactsFromIndexedDB();
    if (!selfUid || !users.length) {
      if (dbScanRetry < 12) {
        dbScanRetry += 1;
        scheduleDbChatListScan(5000, force);
      }
      return;
    }
    dbScanRetry = 0;
    sendChatListPeers(users, force);
  } catch (err: any) {
    log("db-chatlist-scan-error", err?.message || String(err));
    if (dbScanRetry < 12) {
      dbScanRetry += 1;
      scheduleDbChatListScan(5000, force);
    }
  } finally {
    dbScanInFlight = false;
  }
}

function scheduleDbChatListScan(delay = 1500, force = false) {
  if (dbScanTimer) window.clearTimeout(dbScanTimer);
  dbScanTimer = window.setTimeout(() => {
    dbScanTimer = null;
    void scanChatListFromIndexedDB(force);
  }, delay);
}

// Per-session unread count. Telegram Web stores each dialog with unread_count,
// so the account's total is available even when another account is on screen.
// This powers the new-message label on the session cards.
let reportedUnread = -1;
let unreadScanInFlight = false;
async function scanUnreadFromIndexedDb() {
  if (unreadScanInFlight) return;
  unreadScanInFlight = true;
  try {
    let total = 0;
    for (const databaseName of await listTwebDatabases()) {
      const db = await openDb(databaseName);
      if (!db) continue;
      try {
        if (!db.objectStoreNames.contains("dialogs")) continue;
        for (const raw of await readAll(db, "dialogs")) {
          const dialog = raw?.dialog ?? raw;
          const count = Number(dialog?.unread_count ?? dialog?.unreadCount ?? 0);
          if (Number.isFinite(count) && count > 0) total += Math.min(count, 999);
        }
      } finally {
        try { db.close(); } catch {}
      }
    }
    total = Math.min(total, 9999);
    if (total !== reportedUnread) {
      reportedUnread = total;
      ipcRenderer.send("tg:unread-count", { accountId, count: total });
      log("unread-scan", { total });
    }
  } catch (err: any) {
    log("unread-scan-error", err?.message || String(err));
  } finally {
    unreadScanInFlight = false;
  }
}

function scanChatList() {
  applyDuplicateBadges();
  if (chatListTimer) return;
  chatListTimer = window.setTimeout(() => {
    chatListTimer = null;
    void (async () => {
      const rows = chatListRows().slice(0, 300);
      // Cheap change detection before copying every title / loading users.
      const cheapKey = rows.map((row) => {
        const title = chatRowTitle(row);
        return (row.getAttribute("data-peer-id") || "") + ":" + (title?.textContent || "").replace(/\s+/g, " ").trim().slice(0, 120);
      }).join("|");
      if (!rows.length || cheapKey === lastChatListCheapKey) return;
      lastChatListCheapKey = cheapKey;
      // Enrich every visible chat with username + phone from Telegram's own
      // user store, so the CRM scan stores the Telegram user id together with
      // username and phone — not just the numeric id. That is what lets the
      // server recognise the same client across different Telegram accounts.
      let users: Awaited<ReturnType<typeof loadTwebUsers>> | null = null;
      try { users = await loadTwebUsers(); } catch {}
      const peers = rows.map((row) => {
        const telegramUserId = row.getAttribute("data-peer-id") || "";
        const titleEl = row.querySelector<HTMLElement>(".dialog-title .user-title, .dialog-title .peer-title, .dialog-title, .user-title, .peer-title");
        // Read the name from a clone without our own badge/heart markers,
        // otherwise "TAKEN"/"❤️" would be stored as part of the client name.
        let clientName = "";
        if (titleEl) {
          const clone = titleEl.cloneNode(true) as HTMLElement;
          clone.querySelectorAll(".okscrm-dup-badge, .okscrm-heart-marker").forEach((n) => n.remove());
          clientName = (clone.textContent || "").replace(/\s+/g, " ").trim().slice(0, 160);
        }
        const info = describeUser(users?.byId.get(telegramUserId));
        return {
          telegramUserId,
          telegramUsername: info.username,
          phoneNumber: info.phone,
          clientName: clientName || info.name || telegramUserId
        };
      }).filter((p) => p.telegramUserId);
      const key = peers.map((p) => `${p.telegramUserId}:${p.telegramUsername}:${p.phoneNumber}`).join(",");
      if (!peers.length || key === lastChatListKey) return;
      lastChatListKey = key;
      ipcRenderer.send("tg:chatlist-peers", { accountId, peerIds: peers.map((p) => p.telegramUserId), peers });
    })();
  }, 1200);
  scheduleDbChatListScan(2000);
}

ipcRenderer.on("tg:duplicate-peers", (_event, payload: any) => {
  duplicatePeers = payload?.duplicates && typeof payload.duplicates === "object" ? payload.duplicates : {};
  for (const id of Object.keys(duplicatePeers)) {
    if (/^\d+$/.test(id)) registeredPeerIds.add(id);
  }
  if (Array.isArray(payload?.registeredIds)) {
    for (const id of payload.registeredIds) {
      const value = String(id);
      if (/^\d+$/.test(value)) registeredPeerIds.add(value);
    }
    hasRegisteredPeerInfo = true;
  }
  applyDuplicateBadges();
});
ipcRenderer.on("tg:registered-peers", (_event, payload: any) => {
  if (!Array.isArray(payload?.ids)) return;
  registeredPeerIds = new Set(payload.ids.map((id: any) => String(id)).filter((id: string) => /^\d+$/.test(id)));
  hasRegisteredPeerInfo = true;
  applyDuplicateBadges();
});
// Re-poll periodically so a client claimed elsewhere a moment ago gets badged
// without the agent having to scroll or reopen anything.
window.setInterval(() => { if (document.hidden) return; lastChatListKey = ""; lastChatListCheapKey = ""; scanChatList(); }, 12000);
window.setInterval(() => { if (document.hidden) return; lastDbChatListKey = ""; void scanChatListFromIndexedDB(true); }, 60000);
window.setInterval(() => { if (!document.hidden) applyHeartMarkers(); }, 5000);
// Runs even while this account is hidden so every session card stays current.
window.setInterval(() => { void scanUnreadFromIndexedDb(); }, 5000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) void scanUnreadFromIndexedDb(); });
