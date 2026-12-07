import { app, BrowserWindow, WebContentsView, ipcMain, nativeImage, Notification, Tray, Menu, protocol, session, shell, webContents } from "electron";
import electronUpdater from "electron-updater";
import { readFile as readFileAsync } from "node:fs/promises";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";

const { autoUpdater } = electronUpdater;

// Performance: keep Telegram Web responsive and reuse disk cache aggressively.
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
app.commandLine.appendSwitch("enable-gpu-rasterization");
app.commandLine.appendSwitch("disk-cache-size", String(256 * 1024 * 1024));

type Account = { _id: string; label: string; phoneNumber?: string; proxyUrl?: string; status?: string };
type SavedAuthSession = { server: string; token: string; user: { id: string; name: string; role: string; orgId: string } };
let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let accounts: Account[] = [];
let activeId: string | null = null;
let authLoggedIn = false;

const ACCOUNTS_CACHE = () => join(app.getPath("userData"), "telegram-accounts-cache.json");
const AUTH_SESSION_FILE = () => join(app.getPath("userData"), "okscrm-auth.json");
function readCachedAccounts(): Account[] {
  try {
    const parsed = JSON.parse(readFileSync(ACCOUNTS_CACHE(), "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}
function writeCachedAccounts(next: Account[]) {
  try { writeFileSync(ACCOUNTS_CACHE(), JSON.stringify(next), "utf8"); } catch {}
}
function readSavedAuth(): SavedAuthSession | null {
  try {
    const parsed = JSON.parse(readFileSync(AUTH_SESSION_FILE(), "utf8"));
    if (parsed?.token && parsed?.user?.id && parsed?.server) return parsed;
  } catch {}
  return null;
}
function writeSavedAuth(next: SavedAuthSession | null) {
  try {
    if (!next) rmSync(AUTH_SESSION_FILE(), { force: true });
    else writeFileSync(AUTH_SESSION_FILE(), JSON.stringify(next), "utf8");
  } catch {}
}
function flushSessionStorage(ses: Electron.Session | undefined | null) {
  if (!ses) return;
  try { ses.flushStorageData(); } catch {}
  try { void ses.cookies.flushStore().catch(() => {}); } catch {}
}
function flushAllSessions() {
  flushSessionStorage(session.defaultSession);
  for (const view of views.values()) {
    if (!view.webContents.isDestroyed()) flushSessionStorage(view.webContents.session);
  }
}

type UpdateStatus = {
  state: "idle" | "checking" | "available" | "downloading" | "downloaded" | "up-to-date" | "error";
  version?: string;
  percent?: number;
  message?: string;
};
let currentUpdateStatus: UpdateStatus = { state: "idle" };
let manualUpdateCheck = false;
let updaterInitialized = false;
function setUpdateStatus(next: UpdateStatus) {
  currentUpdateStatus = next;
  send("app:update-status", next);
}
async function checkForAppUpdates(silent = false): Promise<UpdateStatus> {
  if (!app.isPackaged && !process.env.OKSCRM_UPDATE_URL) {
    if (!silent) {
      setUpdateStatus({ state: "up-to-date", version: app.getVersion(), message: "OTA updates run in packaged builds." });
    }
    return currentUpdateStatus;
  }
  manualUpdateCheck = !silent;
  try {
    await autoUpdater.checkForUpdates();
  } catch (err: any) {
    if (!silent) {
      setUpdateStatus({ state: "error", message: String(err?.message || err || "Update check failed") });
    }
  }
  return currentUpdateStatus;
}
function setupAutoUpdater() {
  if (updaterInitialized) return;
  updaterInitialized = true;
  if (process.env.OKSCRM_UPDATE_URL) {
    try { autoUpdater.setFeedURL({ provider: "generic", url: process.env.OKSCRM_UPDATE_URL }); } catch {}
  }
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on("checking-for-update", () => setUpdateStatus({ state: "checking" }));
  autoUpdater.on("update-available", (info) => setUpdateStatus({ state: "available", version: info?.version }));
  autoUpdater.on("update-not-available", (info) => {
    manualUpdateCheck = false;
    setUpdateStatus({ state: "up-to-date", version: info?.version || app.getVersion() });
  });
  autoUpdater.on("download-progress", (p) => {
    setUpdateStatus({
      state: "downloading",
      version: currentUpdateStatus.version,
      percent: Math.min(100, Math.max(0, Math.round(p?.percent || 0)))
    });
  });
  autoUpdater.on("update-downloaded", (info) => {
    manualUpdateCheck = false;
    setUpdateStatus({ state: "downloaded", version: info?.version, percent: 100 });
  });
  app.on("before-quit-for-update" as any, () => {
    app.isQuitting = true;
    flushAllSessions();
  });
  autoUpdater.on("error", (err) => {
    const raw = String(err?.message || err || "Update check failed");
    vlog("[updater:error]", raw);
    const shortMsg = /\b404\b/i.test(raw)
      ? "No published release found yet (404)."
      : /ENOTFOUND|ECONNREFUSED|ERR_NAME_NOT_RESOLVED|net::/i.test(raw)
        ? "Cannot reach update server."
        : raw.split(/\r?\n/)[0].slice(0, 140);
    if (manualUpdateCheck) setUpdateStatus({ state: "error", message: shortMsg });
    else setUpdateStatus({ state: "idle" });
    manualUpdateCheck = false;
  });
  if (app.isPackaged || process.env.OKSCRM_UPDATE_URL) {
    setTimeout(() => { void checkForAppUpdates(true); }, 8000);
    setInterval(() => { void checkForAppUpdates(true); }, 4 * 60 * 60 * 1000);
  }
}
// Activation requested before the account's view finished being created; applied
// as soon as the view exists so a click right after adding a session is not lost.
let pendingActiveId: string | null = null;
let views = new Map<string, WebContentsView>();
let identities = new Map<string, any>();
// Unread message count per Telegram account, parsed from the web client tab
// title (for example "(3) Telegram"). Telegram keeps updating that title even
// while the account's view is hidden, so every session can be badged without
// polling the CRM server.
let unreadByAccount = new Map<string, number>();
let muted = false;
let closingToTray = false;
let customBounds: { x: number; y: number; width: number; height: number } | null = null;
let disabledSessions = new Set<string>();
let translationSettings = { enabled: true, targetLang: "en", outgoingEnabled: false, outgoingLang: "en" };
let registeredPeerIds: string[] = [];
// Duplicate badges are computed per scanned batch, but the Telegram chat list
// must remember every peer the CRM has already classified. Keeping the merged
// map here means a later scan of a different slice of chats cannot wipe the
// badges of chats that are currently scrolled out of view.
const duplicatePeersByAccount = new Map<string, Record<string, any>>();
// Partitions whose stale service worker has already been cleared. Clearing it is
// slow, so do it once per account per app run, not on every view creation.
const preparedPartitions = new Set<string>();

// The packaged renderer is served from a real, stable origin instead of file://.
// A file:// page has the opaque origin "null", which Better Auth correctly
// rejects for CSRF/origin checks and which cannot be added to a CORS allowlist
// reliably. Loading the shell from app://okscrm gives auth, CORS and Socket.IO a
// normal origin to trust while keeping the renderer isolated from the network.
const APP_SCHEME = "app";
const APP_ORIGIN = "app://okscrm";
protocol.registerSchemesAsPrivileged([
  { scheme: APP_SCHEME, privileges: { standard: true, supportFetchAPI: true, corsEnabled: true, stream: true } }
]);

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".map": "application/json; charset=utf-8"
};

function registerAppProtocol() {
  const rendererRoot = resolve(join(__dirname, "../renderer"));
  protocol.handle(APP_SCHEME, async (request) => {
    try {
      const url = new URL(request.url);
      if (url.host !== "okscrm") return new Response("Not found", { status: 404 });
      const relative = decodeURIComponent(url.pathname).replace(/^\/+/, "") || "index.html";
      const requested = resolve(rendererRoot, relative);
      if (requested !== rendererRoot && !requested.startsWith(rendererRoot + sep)) {
        return new Response("Not found", { status: 404 });
      }
      let filePath = requested;
      let body: Buffer;
      try {
        body = await readFileAsync(filePath);
      } catch {
        // SPA fallback: a route-like path without a file extension serves the
        // shell. Asset requests still return a real 404.
        if (extname(filePath)) return new Response("Not found", { status: 404 });
        filePath = join(rendererRoot, "index.html");
        body = await readFileAsync(filePath);
      }
      return new Response(new Uint8Array(body), {
        headers: { "content-type": MIME_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream" }
      });
    } catch {
      return new Response("Not found", { status: 404 });
    }
  });
}

app.setAppUserModelId("com.okscrm.realestate");

// Present a normal, current Chrome user agent to Telegram. Electron's default UA
// advertises "Electron/<version>" and an app name, which Telegram's web client
// treats as a non-standard browser and can throttle or block. A standard Chrome
// UA is what a real user's browser sends and is the supported way to load the
// web client. Kept in sync with the Chromium version Electron 37 ships.
const CHROME_UA_VERSION = "138.0.0.0";
const TELEGRAM_USER_AGENT =
  process.platform === "win32"
    ? `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_UA_VERSION} Safari/537.36`
    : `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_UA_VERSION} Safari/537.36`;

// Electron normally flips navigator.webdriver to true when any automation is
// enabled. This app is a normal embedded browser the user drives by hand, so
// keep the standard browser surface and avoid being mis-detected.
try { app.commandLine.appendSwitch("disable-blink-features", "AutomationControlled"); } catch {}

// Quiet the very chatty per-message IPC/identity logging in production builds.
const VERBOSE_LOG = !app.isPackaged || process.env.OKSCRM_VERBOSE === "1";
const vlog = (...args: unknown[]) => { if (VERBOSE_LOG) console.log(...args); };

function send(channel: string, payload: unknown) {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
}

function publishAccountUnread(accountId: string, count: number) {
  const next = Math.max(0, Math.floor(Number(count) || 0));
  if (unreadByAccount.get(accountId) === next) return;
  unreadByAccount.set(accountId, next);
  send("tg:account-unread", { accountId, count: next });
}

function canShowTelegramViews(): boolean {
  return Boolean(
    authLoggedIn &&
    customBounds &&
    customBounds.width > 0 &&
    customBounds.height > 0
  );
}

function layoutViews() {
  if (!mainWindow) return;
  const target = canShowTelegramViews() ? customBounds! : null;
  for (const [id, view] of views) {
    if (target && id === activeId) {
      view.setBounds({
        x: Math.max(0, Math.round(target.x)),
        y: Math.max(0, Math.round(target.y)),
        width: Math.max(0, Math.round(target.width)),
        height: Math.max(0, Math.round(target.height))
      });
      view.setVisible(true);
    } else {
      view.setVisible(false);
      view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
    }
  }
}

function isMainSender(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): boolean {
  return !!mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents;
}

function isTelegramSender(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): boolean {
  for (const view of views.values()) {
    if (!view.webContents.isDestroyed() && view.webContents === event.sender) return true;
  }
  return false;
}

function requireMain(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): void {
  if (!isMainSender(event)) throw new Error("Untrusted IPC sender");
}

function allowTelegram(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): boolean {
  return isTelegramSender(event);
}

function activateAccount(id: string) {
  if (!views.has(id)) { pendingActiveId = id; return; }
  pendingActiveId = null;
  activeId = id;
  layoutViews();
  send("tg:active-account", id);
}

function showWindow(accountId?: string, peerId?: string) {
  if (accountId) activateAccount(accountId);
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  if (peerId && accountId) views.get(accountId)?.webContents.executeJavaScript(`location.hash = ${JSON.stringify("#" + peerId)}`).catch(() => {});
}

function notify(title: string, body: string, accountId?: string, peerId?: string) {
  if (muted || !Notification.isSupported()) return;
  // The user is already looking at the app; in-app banners cover these events.
  if (mainWindow?.isFocused()) return;
  const notification = new Notification({ title, body: body.slice(0, 240), silent: false });
  notification.on("click", () => showWindow(accountId, peerId));
  notification.show();
}

const IDENTITY_SCRIPT = `(async () => {
  try {
  const out = { status: "OFFLINE", telegramUserId: "", telegramName: "", telegramUsername: "", phoneNumber: "", profilePhoto: "" };
  const getLocal = (key) => { try { return localStorage.getItem(key) || ""; } catch (e) { return ""; } };
  const idOf = (value) => {
    if (value === null || value === undefined) return "";
    if (typeof value === "number") return value > 0 ? String(value) : "";
    if (typeof value === "string") {
      const text = value.trim();
      if (/^[0-9]+$/.test(text) && text.length > 2) return text;
      try { const parsed = JSON.parse(text); return parsed === value ? "" : idOf(parsed); } catch (e) { return ""; }
    }
    if (typeof value === "object") {
      const keys = ["userId", "user_id", "id", "peerId", "peer_id"];
      for (let i = 0; i < keys.length; i++) { const found = idOf(value[keys[i]]); if (found) return found; }
    }
    return "";
  };
  let myId = "";
  const authKeys = ["user_auth", "account1", "account2", "account3", "account4"];
  for (let i = 0; i < authKeys.length && !myId; i++) myId = idOf(getLocal(authKeys[i]));
  const onLoginScreen = !!document.querySelector(".page-signQR, .page-authCode, .auth-form");
  const hasChatDom = !!document.querySelector(".chatlist, .chatlist-chat, .chatlist-container, .chats-container, .input-message-input, .sidebar-header");
  if (onLoginScreen || (!myId && !hasChatDom)) return out;
  out.status = "ONLINE";
  out.telegramUserId = myId || "";
  const openDb = (name) => new Promise((resolve) => {
    try {
      const request = indexedDB.open(name);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
      request.onblocked = () => resolve(null);
    } catch (e) { resolve(null); }
  });
  const readAll = (db, store) => new Promise((resolve) => {
    try {
      const tx = db.transaction(store, "readonly");
      const request = tx.objectStore(store).getAll();
      request.onsuccess = () => resolve(Array.isArray(request.result) ? request.result : []);
      request.onerror = () => resolve([]);
    } catch (e) { resolve([]); }
  });
  let names = [];
  try {
    if (typeof indexedDB.databases === "function") {
      const databases = await indexedDB.databases();
      names = databases.map((d) => d.name).filter((n) => n && n.indexOf("tweb") !== -1);
    }
  } catch (e) {}
  names.sort((a, b) => Number(b.indexOf("account") !== -1) - Number(a.indexOf("account") !== -1));
  let record = null;
  for (let i = 0; i < names.length && !record; i++) {
    const db = await openDb(names[i]);
    if (!db) continue;
    try {
      if (!db.objectStoreNames.contains("users")) continue;
      const users = await readAll(db, "users");
      if (!users.length) continue;
      for (let j = 0; j < users.length; j++) {
        const candidate = users[j] && users[j].user ? users[j].user : users[j];
        if (!candidate) continue;
        if (myId && (String(candidate.id) === myId || Number(candidate.id) === Number(myId))) { record = candidate; break; }
      }
      if (!record && users.length === 1) record = users[0] && users[0].user ? users[0].user : users[0];
    } finally {
      try { db.close(); } catch (e) {}
    }
  }
  let photoId = "";
  if (record) {
    const first = record.first_name !== undefined ? record.first_name : record.firstName;
    const last = record.last_name !== undefined ? record.last_name : record.lastName;
    out.telegramName = [first, last].filter(Boolean).join(" ").trim();
    const rawUsername = record.username !== undefined ? record.username : (record.usernames && record.usernames[0] && (record.usernames[0].username || record.usernames[0]));
    if (typeof rawUsername === "string") out.telegramUsername = rawUsername.replace(/^@/, "");
    const phoneRaw = record.phone ? String(record.phone) : "";
    if (phoneRaw) out.phoneNumber = phoneRaw.charAt(0) === "+" ? phoneRaw : "+" + phoneRaw;
    const photo = record.photo;
    if (photo) photoId = photo.photo_id || photo.photoId || "";
  }
  if (!out.telegramName) {
    const el = document.querySelector(".profile-container .peer-title, .profile-avatars-info .peer-title, .profile-info .peer-title, .sidebar-header .peer-title");
    out.telegramName = el && el.textContent ? el.textContent.trim() : "";
  }
  if (!out.telegramUsername) {
    const el = document.querySelector(".profile-container .peer-subtitle, .profile-avatars-info .peer-subtitle, .profile-info .peer-subtitle, .sidebar-header__subtitle");
    const text = el && el.textContent ? el.textContent.trim() : "";
    if (text.charAt(0) === "@") out.telegramUsername = text.slice(1);
  }
  const toPhoto = async (blob) => {
    if (!blob || !blob.type || blob.type.indexOf("image/") !== 0) return "";
    try {
      if (typeof createImageBitmap === "function") {
        const bitmap = await createImageBitmap(blob);
        const canvas = document.createElement("canvas");
        canvas.width = 128; canvas.height = 128;
        const ctx = canvas.getContext("2d");
        if (ctx) { ctx.drawImage(bitmap, 0, 0, 128, 128); if (bitmap.close) bitmap.close(); return canvas.toDataURL("image/jpeg", 0.86); }
        if (bitmap.close) bitmap.close();
      }
    } catch (e) {}
    return "";
  };
  let img = null;
  if (myId) {
    const selectors = [
      '[data-peer-id="' + myId + '"] img.avatar-photo',
      '[data-peer-id="' + myId + '"] img',
      'avatar-element[data-peer-id="' + myId + '"] img',
      '.sidebar-header [data-peer-id="' + myId + '"] img',
      '.sidebar-header [data-peer-id="' + myId + '"] canvas',
    ];
    for (let i = 0; i < selectors.length && !img; i++) {
      const node = document.querySelector(selectors[i]);
      if (node && (node.currentSrc || node.src)) img = node;
    }
    if (!img) {
      const header = document.querySelector(".sidebar-header, .sidebar-header__avatar, #column-left .sidebar-header");
      const headerPeer = header && (header.closest('[data-peer-id="' + myId + '"]') || header.querySelector('[data-peer-id="' + myId + '"]'));
      if (headerPeer || !header?.querySelector("[data-peer-id]")) {
        const node = header?.querySelector("img.avatar-photo, img");
        if (node && (node.currentSrc || node.src)) img = node;
      }
    }
  }
  const src = img ? (img.currentSrc || img.src) : "";
  if (src) {
    try {
      if (src.indexOf("data:") === 0) {
        out.profilePhoto = src.slice(0, 400000);
      } else {
        const response = await fetch(src, { credentials: "include" });
        out.profilePhoto = await toPhoto(await response.blob());
      }
    } catch (e) {}
  }
  if (!out.profilePhoto && photoId && typeof caches !== "undefined") {
    try {
      const cacheNames = await caches.keys();
      for (let i = 0; i < cacheNames.length && !out.profilePhoto; i++) {
        const cache = await caches.open(cacheNames[i]);
        const requests = await cache.keys();
        for (let j = 0; j < requests.length; j++) {
          const url = requests[j].url;
          if (url.indexOf(String(photoId)) === -1) continue;
          if (url.indexOf("peerPhoto") === -1 && url.indexOf("photo") === -1) continue;
          const response = await cache.match(requests[j]);
          if (response) { out.profilePhoto = await toPhoto(await response.blob()); if (out.profilePhoto) break; }
        }
      }
    } catch (e) {}
  }
  return out;
  } catch (e) { return { __error: String(e), stack: String(e && e.stack || e) }; }
})()`;

let identityTimers = new Map<string, ReturnType<typeof setInterval>>();
let identitySignatures = new Map<string, string>();
// Cheap "has anything changed" probe. Runs every tick; the expensive IndexedDB
// scan (IDENTITY_SCRIPT) only runs when this signature changes or on a slow
// periodic refresh. Keeps many open sessions inexpensive.
const identityLightState = new Map<string, string>();
const identityFullTick = new Map<string, number>();
const IDENTITY_LIGHT_SCRIPT = `(() => {
  try {
    const get = (k) => { try { return localStorage.getItem(k) || ""; } catch (e) { return ""; } };
    const idOf = (v) => {
      if (v === null || v === undefined) return "";
      if (typeof v === "number") return v > 0 ? String(v) : "";
      if (typeof v === "string") {
        const t = v.trim();
        if (/^[0-9]+$/.test(t) && t.length > 2) return t;
        try { const p = JSON.parse(t); return p === v ? "" : idOf(p); } catch (e) { return ""; }
      }
      if (typeof v === "object") { const ks = ["userId","user_id","id","peerId","peer_id"]; for (let i=0;i<ks.length;i++){const f=idOf(v[ks[i]]); if(f) return f;} }
      return "";
    };
    let myId = "";
    const keys = ["user_auth","account1","account2","account3","account4"];
    for (let i=0;i<keys.length && !myId;i++) myId = idOf(get(keys[i]));
    const onLoginScreen = !!document.querySelector(".page-signQR, .page-authCode, .auth-form");
    const hasChatDom = !!document.querySelector(".chatlist, .chatlist-chat, .chatlist-container, .chats-container, .input-message-input, .sidebar-header");
    return { myId, onLoginScreen, hasChatDom };
  } catch (e) { return { myId: "", onLoginScreen: false, hasChatDom: false }; }
})()`;

function publishIdentity(accountId: string, info: any) {
  if (!info) return;
  const payload = {
    accountId,
    status: info.status === "ONLINE" ? "ONLINE" : "OFFLINE",
    telegramUserId: info.telegramUserId || "",
    telegramName: info.telegramName || "",
    telegramUsername: info.telegramUsername || "",
    phoneNumber: info.phoneNumber || "",
    profilePhoto: info.profilePhoto || ""
  };
  const signature = JSON.stringify(payload);
  if (identitySignatures.get(accountId) === signature) return;
  identitySignatures.set(accountId, signature);
  identities.set(accountId, payload);
  vlog(`[identity] ${accountId} ${payload.status} name="${payload.telegramName}" user="${payload.telegramUsername}" photo=${payload.profilePhoto ? "yes" : "no"}`);
  if (payload.status === "ONLINE") {
    const view = views.get(accountId);
    if (view && !view.webContents.isDestroyed()) flushSessionStorage(view.webContents.session);
  }
  send("tg:identity", payload);
}

function stopIdentityWatch(accountId: string) {
  const timer = identityTimers.get(accountId);
  if (timer) clearInterval(timer);
  identityTimers.delete(accountId);
}

function destroyTelegramView(accountId: string) {
  stopIdentityWatch(accountId);
  if (unreadByAccount.get(accountId) !== 0) publishAccountUnread(accountId, 0);
  unreadByAccount.delete(accountId);
  if (pendingActiveId === accountId) pendingActiveId = null;
  const view = views.get(accountId);
  if (view) {
    try { flushSessionStorage(view.webContents.session); } catch {}
    try { mainWindow?.contentView.removeChildView(view); } catch {}
    try { view.webContents.close(); } catch {}
    views.delete(accountId);
  duplicatePeersByAccount.delete(accountId);
  }
  identities.delete(accountId);
  identitySignatures.delete(accountId);
  identityLightState.delete(accountId);
  identityFullTick.delete(accountId);
}

async function shutdownAccount(accountId: string) {
  disabledSessions.add(accountId);
  destroyTelegramView(accountId);
  if (activeId === accountId) {
    activeId = null;
  }
  layoutViews();
  send("tg:active-account", activeId);
  send("tg:session-state", { accountId, enabled: false });
}

async function startAccount(accountId: string) {
  disabledSessions.delete(accountId);
  const account = accounts.find((a) => a._id === accountId);
  if (!account) return;
  if (!views.has(accountId)) await createTelegramView(account);
  if (!activeId) activeId = accountId;
  layoutViews();
  send("tg:session-state", { accountId, enabled: true });
}

function startIdentityWatch(view: WebContentsView, accountId: string) {
  stopIdentityWatch(accountId);
  const run = async (force = false) => {
    try {
      // The view can be destroyed while a timer is pending (account removed or
      // session reloaded); reading webContents then throws.
      if (!view || !view.webContents || view.webContents.isDestroyed()) return;
      let light: any = null;
      try { light = await view.webContents.executeJavaScript(IDENTITY_LIGHT_SCRIPT, true); } catch { return; }
      const signature = `${light?.onLoginScreen ? 1 : 0}|${light?.myId || ""}|${light?.hasChatDom ? 1 : 0}`;
      const tick = (identityFullTick.get(accountId) || 0) + 1;
      identityFullTick.set(accountId, tick);
      const periodic = tick % 15 === 0; // slow full refresh (~1 minute) for name/photo drift
      if (!force && identities.has(accountId) && identityLightState.get(accountId) === signature && !periodic) return;
      identityLightState.set(accountId, signature);
      const info = await view.webContents.executeJavaScript(IDENTITY_SCRIPT, true);
      if (info && info.__error) { vlog(`[identity] ${accountId} script-error ${info.__error}`); vlog(info.stack || ""); return; }
      publishIdentity(accountId, info);
    } catch (error) {
      vlog(`[identity] ${accountId} error ${String(error)}`);
    }
  };
  // First probe soon after load so a signed-in session turns ONLINE quickly,
  // then poll every 4s; the heavy scan only runs when the light probe changes.
  setTimeout(() => run(true), 600);
  identityTimers.set(accountId, setInterval(() => run(false), 6000));
}

async function createTelegramView(account: Account) {
  const partition = `persist:tg_${account._id}`;
  const ses = session.fromPartition(partition);
  // Present a standard browser identity to Telegram (see TELEGRAM_USER_AGENT).
  try { ses.setUserAgent(TELEGRAM_USER_AGENT); } catch {}
  // Telegram registers a service worker that intercepts navigations. When that
  // worker's storage is stale it answers the fetch event with a promise that
  // never settles, so the page sits on "loading" forever. Drop any existing
  // registration once, then refuse to install it again; the app loads from the
  // network. (Clearing is slow, so it is guarded by preparedPartitions.)
  if (!preparedPartitions.has(partition)) {
    preparedPartitions.add(partition);
    try { await (ses.serviceWorkers as any)?.clearStorageData?.({ storages: ["serviceworkers"] }); } catch {}
  }
  try {
    // Re-installing replaces the previous handler for this session (it does not
    // stack), so this is safe to run on every view creation.
    ses.webRequest.onBeforeRequest({ urls: ["https://web.telegram.org/*"] }, (details, callback) => {
      if (/\/sw-[^/?]+\.js(?:$|\?)/.test(details.url)) callback({ cancel: true });
      else callback({});
    });
  } catch {}
  // Without an account proxy this session must connect directly. Otherwise
  // Chromium honours the system's WPAD auto-detect setting and every remote
  // request stalls on the proxy probe; localhost is bypassed by that probe,
  // so only Telegram and other external pages look broken.
  try {
    if (account.proxyUrl) await ses.setProxy({ proxyRules: account.proxyUrl });
    else await ses.setProxy({ mode: "direct" });
  } catch (error) {
    if (account.proxyUrl) send("app:error", `Proxy configuration failed for ${account.label}: ${String(error)}`);
  }
  // Telegram is remote content. Grant only the capabilities the web client
  // actually needs; notifications are delivered by the native app instead.
  const allowedPermissions = new Set(["media", "fullscreen", "clipboard-read", "clipboard-sanitized-write", "clipboard-write"]);
  try {
    ses.setPermissionRequestHandler((_webContents, permission, callback) => {
      callback(allowedPermissions.has(permission));
    });
    ses.setPermissionCheckHandler((_webContents, permission) => allowedPermissions.has(permission));
  } catch {}

  const view = new WebContentsView({
    webPreferences: {
      session: ses,
      preload: join(__dirname, "../preload/telegram.cjs"),
      additionalArguments: [`--okscrm-account-id=${account._id}`],
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
      devTools: !app.isPackaged,
      spellcheck: false,
      backgroundThrottling: false
    }
  });
  view.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  view.webContents.on("context-menu", (_e, params) => {
    const menu = Menu.buildFromTemplate([
      { role: "cut", enabled: params.editFlags.canCut },
      { role: "copy", enabled: params.editFlags.canCopy },
      { role: "paste", enabled: params.editFlags.canPaste },
      { type: "separator" },
      { role: "selectAll" }
    ]);
    menu.popup();
  });

  // Never let the Telegram view navigate to an arbitrary site with this
  // session/preload attached. Ordinary links open in the system browser.
  view.webContents.on("will-navigate", (event, url) => {
    try {
      const parsed = new URL(url);
      if (parsed.protocol === "https:" && parsed.hostname === "web.telegram.org") return;
      if (url === "about:blank") return;
    } catch {}
    event.preventDefault();
    if (/^https:\/\//.test(url)) shell.openExternal(url);
  });
  view.webContents.on("did-finish-load", () => {
    vlog("[tg:did-finish-load]", account._id);
    flushSessionStorage(ses);
    send("tg:account-loaded", account._id);
    startIdentityWatch(view, account._id);
    try { view.webContents.send("tg:translation-settings", translationSettings); } catch {}
    try { view.webContents.send("tg:registered-peers", { ids: registeredPeerIds }); } catch {}
    const cachedDuplicates = duplicatePeersByAccount.get(account._id);
    if (cachedDuplicates) {
      try { view.webContents.send("tg:duplicate-peers", { duplicates: cachedDuplicates, registeredIds: registeredPeerIds }); } catch {}
    }
  });
  view.webContents.on("ipc-message", (_event, channel) => {
    if (!VERBOSE_LOG) return;
    const ch = String(channel);
    if (ch.startsWith("tg:") || ch.includes("translate") || ch.includes("invoke")) console.log("[tg:ipc]", account._id, ch);
  });
  view.webContents.on("console-message", (_event, level, message, line, sourceId) => {
    const msg = String(message);
    if (msg.includes("[okscrm-tg]") || level >= 2) vlog(`[telegram:${level}] ${msg} (${sourceId}:${line})`);
  });
  view.webContents.on("render-process-gone", (_event, details) => send("app:error", `Telegram tab stopped: ${details.reason}`));
  view.setVisible(false);
  view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
  mainWindow?.contentView.addChildView(view);
  views.set(account._id, view);
  if (pendingActiveId === account._id) {
    pendingActiveId = null;
    activeId = account._id;
    send("tg:active-account", account._id);
  } else if (!activeId && !disabledSessions.has(account._id)) {
    activeId = account._id;
  }
  layoutViews();
  vlog(`[telegram] creating view ${account._id} (${account.label})`);
  startIdentityWatch(view, account._id);
  view.webContents.on("did-fail-load", (_e, code, desc, url) => {
    if (code === -3) return; // aborted because a newer navigation started; not a real failure
    vlog(`[tg:did-fail-load] ${account._id} ${code} ${desc} ${url}`);
  });
  view.webContents.on("dom-ready", () => vlog(`[tg:dom-ready] ${account._id} ${view.webContents.getURL()}`));

  const url = process.env.OKSCRM_TEST_URL || "https://web.telegram.org/k/";
  let loaded = false;
  for (let attempt = 1; attempt <= 4 && !loaded; attempt++) {
    const load = view.webContents.loadURL(url);
    load.catch(() => {}); // a later retry aborts this one; that rejection is expected
    const timeout = new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 20000));
    const status = await Promise.race([
      load.then(() => "ok").catch((error) => `error: ${String(error)}`),
      timeout
    ]);
    if (status === "ok") { loaded = true; break; }
    vlog(`[tg:load-failed] ${account._id} attempt ${attempt} ${status}`);
    if (view.webContents.isDestroyed()) break;
    await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
  }
  if (!loaded) send("app:error", `Telegram did not open for ${account.label}. Use "Reload session".`);
  return view;
}

async function setAccounts(next: Account[]) {
  const keep = new Set(next.map(item => item._id));
  for (const id of Array.from(views.keys())) {
    if (!keep.has(id)) destroyTelegramView(id);
  }
  for (const id of Array.from(disabledSessions)) {
    if (!keep.has(id)) disabledSessions.delete(id);
  }
  accounts = next;
  writeCachedAccounts(next);
  if (!accounts.length) customBounds = null;
  for (const account of accounts) {
    if (disabledSessions.has(account._id)) continue;
    if (!views.has(account._id)) {
      createTelegramView(account).catch((error) => {
        console.error(`[telegram] create view failed ${account._id}`, error);
        send("app:error", `Failed to open Telegram session ${account.label}: ${String(error)}`);
      });
    }
  }
  if (!activeId || (!views.has(activeId) && !disabledSessions.has(activeId)) || disabledSessions.has(activeId)) {
    activeId = accounts.find((a) => views.has(a._id) && !disabledSessions.has(a._id))?._id ?? accounts[0]?._id ?? null;
  }
  layoutViews();
  for (const account of accounts) {
    if (disabledSessions.has(account._id)) {
      send("tg:session-state", { accountId: account._id, enabled: false });
      continue;
    }
    const cached = identities.get(account._id);
    if (cached) send("tg:identity", cached);
  }
}

function loadTrayIcon(): Electron.NativeImage {
  const candidates = [
    join(app.getAppPath(), "build", "icon.png"),
    join(__dirname, "..", "..", "build", "icon.png"),
    process.resourcesPath ? join(process.resourcesPath, "icon.png") : ""
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      const image = nativeImage.createFromPath(candidate);
      if (!image.isEmpty()) return image;
    } catch {}
  }
  // A blank image keeps the tray functional even when the icon is missing.
  return nativeImage.createEmpty();
}

function createWindow() {
  // Keep edit accelerators (Ctrl+C/V/X/A) working after removing the visible menu bar.
  const focusedWc = () => webContents.getFocusedWebContents();
  Menu.setApplicationMenu(Menu.buildFromTemplate([{
    label: "Edit",
    submenu: [
      { label: "Undo", accelerator: "CmdOrCtrl+Z", click: () => focusedWc()?.undo() },
      { label: "Redo", accelerator: "CmdOrCtrl+Shift+Z", click: () => focusedWc()?.redo() },
      { type: "separator" },
      { label: "Cut", accelerator: "CmdOrCtrl+X", click: () => focusedWc()?.cut() },
      { label: "Copy", accelerator: "CmdOrCtrl+C", click: () => focusedWc()?.copy() },
      { label: "Paste", accelerator: "CmdOrCtrl+V", click: () => focusedWc()?.paste() },
      { label: "Select All", accelerator: "CmdOrCtrl+A", click: () => focusedWc()?.selectAll() }
    ]
  }]));
  mainWindow = new BrowserWindow({
    width: 1500, height: 920, minWidth: 1080, minHeight: 680,
    show: false, backgroundColor: "#0b1020",
    frame: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, "../preload/index.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
      devTools: !app.isPackaged
    }
  });
  mainWindow.setMenuBarVisibility(false);
  // Deny sensitive web platform permissions. Allow clipboard so copy/paste works in Telegram.
  try {
    const allow = new Set(["clipboard-read", "clipboard-sanitized-write", "clipboard-write"]);
    session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => callback(allow.has(permission)));
    session.defaultSession.setPermissionCheckHandler((_webContents, permission) => allow.has(permission));
  } catch {}
  mainWindow.on("ready-to-show", () => mainWindow?.show());
  mainWindow.on("resize", layoutViews);
  mainWindow.on("maximize", () => { layoutViews(); send("window:state", { maximized: true }); });
  mainWindow.on("unmaximize", () => { layoutViews(); send("window:state", { maximized: false }); });
  mainWindow.on("focus", () => {
    if (!canShowTelegramViews()) return;
    const active = activeId ? views.get(activeId) : null;
    if (active && !active.webContents.isDestroyed()) active.webContents.focus();
  });
  // The shell is a local SPA; it must never navigate away (a stray link or a
  // bad redirect would otherwise replace the whole app with a web page).
  mainWindow.webContents.on("will-navigate", (event, url) => {
    const current = mainWindow?.webContents.getURL() ?? "";
    if (url !== current) event.preventDefault();
  });
  mainWindow.webContents.on("will-attach-webview", (event) => event.preventDefault());
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  mainWindow.on("close", event => {
    if (!app.isQuitting && tray) { event.preventDefault(); mainWindow?.hide(); }
  });
  mainWindow.webContents.on("console-message", (_e, level, message, line, sourceId) => {
    vlog(`[renderer:${level}] ${message} (${sourceId}:${line})`);
  });
  mainWindow.webContents.on("did-fail-load", (_e, code, desc, url) => {
    console.error("[did-fail-load]", code, desc, url);
  });
  mainWindow.webContents.on("render-process-gone", (_e, details) => {
    console.error("[render-process-gone]", details);
  });
  if (!app.isPackaged) mainWindow.webContents.openDevTools({ mode: "detach" });

  // Restore last known Telegram accounts only when an AGENT auth session exists;
  // views remain hidden until the workspace mounts and reports valid bounds.
  const savedAuth = readSavedAuth();
  if (savedAuth?.token && savedAuth?.user?.role === "AGENT") {
    const cachedAccounts = readCachedAccounts();
    if (cachedAccounts.length) {
      void setAccounts(cachedAccounts);
    }
  }

  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
  else mainWindow.loadURL(`${APP_ORIGIN}/index.html`);
  // Re-attach any Telegram views created before this window existed.
  for (const view of views.values()) {
    try { mainWindow.contentView.addChildView(view); } catch {}
  }
  layoutViews();
  tray = new Tray(loadTrayIcon());
  tray.setToolTip("OKSCRM is running");
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "Open OKSCRM", click: () => showWindow() },
    { label: "Check for updates", click: () => { showWindow(); void checkForAppUpdates(false); } },
    { label: "Mute notifications", type: "checkbox", checked: muted, click: item => { muted = item.checked; send("notifications:muted", muted); } },
    { type: "separator" },
    { label: "Quit", click: () => { app.isQuitting = true; app.quit(); } }
  ]));
  tray.on("double-click", () => showWindow());
}

declare global { namespace Electron { interface App { isQuitting?: boolean } } }

// Never run two copies of the app: concurrent instances share the same
// userData/Telegram partitions and make the second one look like it has
// network/session problems.
const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => showWindow());
  app.whenReady().then(() => {
    registerAppProtocol();
    createWindow();
    setupAutoUpdater();
  });
  app.on("activate", () => showWindow());
  app.on("before-quit", () => {
    app.isQuitting = true;
    flushAllSessions();
  });
}

ipcMain.handle("auth:get-session", (event) => {
  requireMain(event);
  return readSavedAuth();
});
ipcMain.handle("auth:save-session", (event, next: SavedAuthSession | null) => {
  requireMain(event);
  writeSavedAuth(next && next.token && next.user?.id && next.server ? next : null);
  flushSessionStorage(session.defaultSession);
  return true;
});
ipcMain.handle("auth:clear-session", (event) => {
  requireMain(event);
  authLoggedIn = false;
  customBounds = null;
  writeSavedAuth(null);
  layoutViews();
  flushSessionStorage(session.defaultSession);
  return true;
});
ipcMain.handle("auth:set-state", (event, loggedIn: boolean) => {
  requireMain(event);
  authLoggedIn = Boolean(loggedIn);
  if (!authLoggedIn) customBounds = null;
  layoutViews();
  return authLoggedIn;
});
ipcMain.handle("tg:set-accounts", async (event, list: Account[]) => {
  requireMain(event);
  vlog(`[tg:set-accounts] received ${Array.isArray(list) ? list.length : "invalid"} accounts`);
  return setAccounts(list);
});
ipcMain.handle("tg:set-bounds", (event, rect: { x: number; y: number; width: number; height: number } | null) => {
  requireMain(event);
  customBounds = rect;
  layoutViews();
});
ipcMain.handle("tg:activate", (event, id: string) => { requireMain(event); return activateAccount(id); });
function reloadTelegramView(id: string) {
  const view = views.get(id);
  if (!view || view.webContents.isDestroyed()) return false;
  // Normal reload uses the HTTP cache, so it is the fastest way to get a live
  // session back. The stale-service-worker hang that used to force a hard
  // reload is already prevented at view creation (the SW is never installed),
  // so we do not need to throw the cache away here.
  try {
    if (!view.webContents.getURL()) view.webContents.loadURL(process.env.OKSCRM_TEST_URL || "https://web.telegram.org/k/");
    else view.webContents.reload();
  } catch {}
  // Restart identity detection immediately instead of waiting for the next poll.
  startIdentityWatch(view, id);
  return true;
}
ipcMain.handle("tg:reload", (event, id: string) => { requireMain(event); return reloadTelegramView(id); });
ipcMain.handle("tg:shutdown", async (event, id: string) => { requireMain(event); await shutdownAccount(id); return true; });
ipcMain.handle("tg:start", async (event, id: string) => { requireMain(event); await startAccount(id); return true; });
ipcMain.handle("tg:insert-text", (event, text: string) => {
  requireMain(event);
  if (!activeId) return false;
  views.get(activeId)?.webContents.send("tg:insert-text", String(text).slice(0, 5000));
  return true;
});
const translationCache = new Map<string, string>();
function delay(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }

function extractTranslatedText(data: any): string {
  // googleapis /translate_a/single shape: [[["translated","original",...], ...], ...]
  if (Array.isArray(data?.[0])) {
    const joined = data[0].map((part: any) => (Array.isArray(part) ? String(part[0] ?? "") : "")).join("").trim();
    if (joined) return joined;
  }
  // clients5.google.com/translate_a/t shape: ["translated", ...] or [["translated", ...]]
  if (Array.isArray(data)) {
    if (typeof data[0] === "string") return data[0].trim();
    if (Array.isArray(data[0]) && typeof data[0][0] === "string") return data[0][0].trim();
  }
  if (typeof data === "string") return data.trim();
  // Some variants return {sentences:[{trans:"..."}, ...]}
  if (Array.isArray(data?.sentences)) {
    const joined = data.sentences.map((s: any) => String(s?.trans ?? "")).join("").trim();
    if (joined) return joined;
  }
  return "";
}

type TranslateResult = { text: string; error?: string };

// Provider cooldowns prevent hammering endpoints that are rate-limited/blocked.
const translateCooldownUntil = new Map<string, number>();

function translateCooldownKey(name: string) {
  return name.toLowerCase().includes("mymemory") ? "mymemory"
    : name.toLowerCase().includes("lingva") ? "lingva"
    : "google";
}

function markTranslateCooldown(name: string, status: number, detail: string) {
  const key = translateCooldownKey(name);
  const lower = detail.toLowerCase();
  const quota = /quota|too many|rate|limit|429|403|captcha|just a moment|unusual traffic/.test(lower) || status === 429 || status === 403;
  if (!quota) return;
  const ms = /all available free translations|next available in/i.test(lower) ? 30 * 60_000
    : status === 429 ? 90_000
    : status === 403 ? 5 * 60_000
    : 60_000;
  const until = Date.now() + ms;
  const prev = translateCooldownUntil.get(key) || 0;
  if (until > prev) translateCooldownUntil.set(key, until);
}

function translateCooldownReason(): string | null {
  const now = Date.now();
  const active = [...translateCooldownUntil.entries()].filter(([, until]) => until > now);
  if (!active.length) return null;
  if (active.length >= 2) return "Translation providers are rate-limited right now. Try again in a minute.";
  const [key, until] = active[0];
  const secs = Math.max(5, Math.ceil((until - now) / 1000));
  const label = key === "mymemory" ? "MyMemory" : key === "lingva" ? "Lingva" : "Google";
  return `${label} translation limit reached. Try again in ${secs < 60 ? `${secs}s` : `${Math.ceil(secs / 60)} min`}.`;
}

function sanitizeTranslateDetail(value: string): string {
  const text = String(value || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return "";
  if (/all available free translations for today/i.test(text)) return "daily quota reached";
  if (/just a moment/i.test(text) || /cloudflare/i.test(text)) return "blocked by anti-bot protection";
  if (/too many requests/i.test(text)) return "too many requests";
  return text.slice(0, 120);
}

async function doTranslateOnce(text: string, targetLang: string): Promise<TranslateResult> {
  const q = encodeURIComponent(text);
  const tl = encodeURIComponent(targetLang);
  const errors: string[] = [];

  const tryJsonEndpoint = async (name: string, url: string, pick: (data: any) => string) => {
    const key = translateCooldownKey(name);
    const until = translateCooldownUntil.get(key) || 0;
    if (Date.now() < until) {
      errors.push(`${name}: cooling down`);
      return "";
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const res = await fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          "Accept": "application/json,text/plain,*/*"
        },
        signal: controller.signal
      });
      const body = await res.text();
      if (!res.ok) {
        const detail = sanitizeTranslateDetail(body);
        markTranslateCooldown(name, res.status, `${res.status} ${detail} ${body.slice(0, 120)}`);
        errors.push(`${name}: HTTP ${res.status}${detail ? ` (${detail})` : ""}`);
        return "";
      }
      if (!body || body.trim().startsWith("<")) {
        markTranslateCooldown(name, res.status, "html response");
        errors.push(`${name}: non-JSON response`);
        return "";
      }
      let data: any;
      try { data = JSON.parse(body); } catch { data = body; }
      const translated = String(pick(data) || "").trim();
      if (translated) return translated;
      errors.push(`${name}: empty result`);
      return "";
    } catch (e: any) {
      const msg = String(e?.message || e);
      errors.push(`${name}: ${sanitizeTranslateDetail(msg) || "request failed"}`);
      return "";
    } finally {
      clearTimeout(timer);
    }
  };

  // 1) Google (direct) - several endpoint shapes because public endpoints are flaky.
  const googleEndpoints = [
    ["Google", `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${tl}&dt=t&q=${q}`],
    ["Google", `https://translate.google.com/translate_a/single?client=gtx&sl=auto&tl=${tl}&dt=t&dj=1&q=${q}`],
    ["Google", `https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=${tl}&q=${q}`],
  ] as const;
  for (const [name, url] of googleEndpoints) {
    const translated = await tryJsonEndpoint(name, url, extractTranslatedText);
    if (translated) return { text: translated };
    await delay(150);
  }

  // 2) MyMemory (free, no key) fallback
  const myMemoryUrl = `https://api.mymemory.translated.net/get?q=${q}&langpair=${encodeURIComponent(`autodetect|${targetLang}`)}`;
  const myMemory = await tryJsonEndpoint("MyMemory", myMemoryUrl, (data: any) => {
    const text = String(data?.responseData?.translatedText || "").trim();
    if (!text) return "";
    // MyMemory sometimes returns quota/error messages as the "translation".
    if (/MYMEMORY WARNING|QUERY LENGTH LIMIT|PLEASE SELECT TWO DISTINCT LANGUAGES|INVALID TARGET LANGUAGE/i.test(text)) {
      markTranslateCooldown("MyMemory", 429, text);
      return "";
    }
    return text;
  });
  if (myMemory) return { text: myMemory };

  // 3) Lingva public instances fallback (Google-backed frontend, different endpoints)
  const lingvaInstances = ["https://lingva.ml", "https://lingva.lunar.icu", "https://translate.plausibility.cloud"];
  for (const base of lingvaInstances) {
    const lingva = await tryJsonEndpoint("Lingva", `${base}/api/v1/auto/${tl}/${q}`, (data: any) => String(data?.translation || "").trim());
    if (lingva) return { text: lingva };
  }

  const cooldownReason = translateCooldownReason();
  const error = cooldownReason || errors.filter(Boolean).slice(-2).join(" | ") || "Translation unavailable right now. Try again later.";
  console.log("[tg:translate] failed", targetLang, error, "text:", text.slice(0, 40));
  return { text: "", error };
}

async function doTranslate(text: string, targetLang: string): Promise<TranslateResult> {
  const key = `${targetLang}::${text}`;
  if (translationCache.has(key)) return { text: translationCache.get(key) || "" };

  // Keep GET URLs safely under browser/proxy limits by chunking long messages.
  const chunks: string[] = [];
  const maxChunk = 1200;
  if (text.length <= maxChunk) {
    chunks.push(text);
  } else {
    let remaining = text;
    while (remaining.length > maxChunk) {
      let cut = remaining.lastIndexOf("\n", maxChunk);
      if (cut < maxChunk * 0.5) cut = remaining.lastIndexOf(" ", maxChunk);
      if (cut < maxChunk * 0.5) cut = maxChunk;
      chunks.push(remaining.slice(0, cut));
      remaining = remaining.slice(cut).trimStart();
    }
    if (remaining) chunks.push(remaining);
  }

  const out: string[] = [];
  for (const chunk of chunks) {
    const translated = await doTranslateOnce(chunk, targetLang);
    if (!translated.text) return { text: "", error: translated.error || "Translation failed" };
    out.push(translated.text);
  }
  const joined = out.join("\n").trim();
  if (joined) {
    if (translationCache.size > 3000) translationCache.clear();
    translationCache.set(key, joined);
  }
  return { text: joined };
}
ipcMain.handle("tg:set-translation", (event, settings: any) => {
  requireMain(event);
  translationSettings = {
    enabled: settings?.enabled !== false,
    targetLang: String(settings?.targetLang || "en"),
    outgoingEnabled: settings?.outgoingEnabled === true,
    outgoingLang: String(settings?.outgoingLang || settings?.targetLang || "en"),
  };
  vlog("[tg:translation] broadcast", translationSettings, "views", views.size);
  for (const view of views.values()) {
    try { view.webContents.send("tg:translation-settings", translationSettings); } catch {}
  }
  return translationSettings;
});
// Up to 4 translations run at once so a burst of messages is not serialised
// behind one slow request; identical in-flight texts share one request.
let translateActive = 0;
const translateWaiters: Array<() => void> = [];
const translateInflight = new Map<string, Promise<TranslateResult>>();
async function withTranslateSlot<T>(job: () => Promise<T>, priority = false): Promise<T> {
  // Outgoing "translate before send" previews are user-blocking: they run
  // immediately instead of queueing behind incoming-message overlays.
  if (!priority && translateActive >= 4) await new Promise<void>((resolve) => translateWaiters.push(resolve));
  translateActive++;
  try { return await job(); }
  finally { translateActive--; translateWaiters.shift()?.(); }
}
function translateText(text: string, targetLang: string, priority = false): Promise<TranslateResult> {
  const key = `${targetLang}::${text}`;
  const cached = translationCache.get(key);
  if (cached) return Promise.resolve({ text: cached });
  const running = translateInflight.get(key);
  if (running) return running;
  const job = withTranslateSlot(() => doTranslate(text, targetLang), priority).finally(() => translateInflight.delete(key));
  translateInflight.set(key, job);
  return job;
}
ipcMain.on("tg:translate", async (event, payload: any) => {
  if (!allowTelegram(event)) return;
  const id = payload?.id;
  const text = String(payload?.text || "").trim();
  const targetLang = String(payload?.targetLang || translationSettings.targetLang || "en");
  const reply = (result: TranslateResult) => {
    try { event.sender.send("tg:translate-result", { id, text: result.text || "", error: result.error || "" }); } catch {}
  };
  if (!text) return reply({ text: "" });
  const priority = payload?.priority === true;
  vlog("[tg:translate] start", targetLang, priority ? "(priority)" : "", text.slice(0, 30));
  const out = await translateText(text, targetLang, priority).catch((e: any) => ({ text: "", error: String(e?.message || e) }));
  vlog("[tg:translate] done", targetLang, String(out.text || out.error || "").slice(0, 60));
  reply(out);
});
ipcMain.handle("notifications:set-muted", (event, value: boolean) => {
  requireMain(event);
  muted = Boolean(value);
  send("notifications:muted", muted);
  return muted;
});
ipcMain.on("tg:peer-detected", (event, payload: any) => {
  if (!allowTelegram(event)) return;
  if (!payload?.accountId || !payload?.peerId || payload.isArchived) return;
  send("tg:peer-detected", payload);
});
ipcMain.on("tg:unread-count", (event, payload: any) => {
  if (!allowTelegram(event)) return;
  if (!payload?.accountId) return;
  publishAccountUnread(String(payload.accountId), Number(payload.count) || 0);
});
ipcMain.on("tg:incoming-message", (event, payload: any) => {
  if (!allowTelegram(event)) return;
  if (!payload?.accountId || payload.isArchived) return;
  const account = accounts.find(item => item._id === payload.accountId);
  const identity = identities.get(String(payload.accountId));
  const label = String(account?.label || identity?.telegramName || "Telegram").trim();
  const username = String(identity?.telegramUsername || "").trim().replace(/^@/, "");
  const phone = String(identity?.phoneNumber || account?.phoneNumber || "").trim();
  const accountText = `${label}${username ? ` (@${username})` : phone ? ` (${phone})` : ""}`;
  const sender = String(payload.senderName || "").trim();
  const knownSender = sender && !/^telegram contact$/i.test(sender) && !/^client$/i.test(sender);
  // Notification rules: show the receiving Telegram account and the original
  // message text only. Auto-translation stays in the chat UI, not in toasts.
  const title = knownSender
    ? `New message from ${sender} - ${accountText}`
    : `New message - ${accountText}`;
  const preview = String(payload.messagePreview ?? "New Telegram message");
  send("tg:incoming-message", payload);
  notify(title, preview, payload.accountId, payload.peerId);
});
ipcMain.on("tg:chatlist-peers", (event, payload: any) => {
  if (!allowTelegram(event)) return;
  if (!payload?.accountId || !Array.isArray(payload.peerIds)) return;
  const peers = Array.isArray(payload.peers)
    ? payload.peers.slice(0, 300).map((p: any) => ({
        telegramUserId: String(p?.telegramUserId || ""),
        telegramUsername: String(p?.telegramUsername || ""),
        phoneNumber: String(p?.phoneNumber || ""),
        clientName: String(p?.clientName || "")
      })).filter((p: any) => p.telegramUserId)
    : undefined;
  send("tg:chatlist-peers", {
    accountId: String(payload.accountId),
    peerIds: payload.peerIds.slice(0, 300).map(String),
    ...(peers ? { peers } : {})
  });
});
ipcMain.handle("tg:set-duplicate-peers", (event, accountId: string, duplicates: Record<string, unknown>, registeredIds: string[] = [], scannedIds: string[] = []) => {
  requireMain(event);
  const view = views.get(String(accountId));
  if (!view || view.webContents.isDestroyed()) return false;
  const id = String(accountId);
  const ids = Array.isArray(registeredIds) ? registeredIds.slice(0, 5000).map(String) : [];
  // Merge instead of replace: each lookup only covers the peers in that batch
  // (visible chat rows or one 300-contact slice). Replacing the whole map made
  // the injected badges blink on/off as the agent scrolled.
  const merged = new Map<string, any>(Object.entries(duplicatePeersByAccount.get(id) ?? {}));
  const scanned = Array.isArray(scannedIds) ? scannedIds.map(String).filter(peerId => /^\d+$/.test(peerId)) : [];
  const incoming = duplicates && typeof duplicates === "object" ? duplicates : {};
  for (const peerId of scanned) {
    if (!(peerId in incoming)) merged.delete(peerId);
  }
  for (const [peerId, info] of Object.entries(incoming)) {
    if (/^\d+$/.test(peerId)) merged.set(peerId, info);
  }
  // Bound memory on very large accounts; oldest entries fall off first.
  while (merged.size > 5000) {
    const oldest = merged.keys().next().value;
    if (oldest === undefined) break;
    merged.delete(oldest);
  }
  const full = Object.fromEntries(merged);
  duplicatePeersByAccount.set(id, full);
  vlog("[dup-cache]", id.slice(-6), "incoming", Object.keys(incoming).length, "scanned", scanned.length, "merged", merged.size);
  view.webContents.send("tg:duplicate-peers", { duplicates: full, registeredIds: ids });
  return true;
});
ipcMain.handle("tg:set-registered-peers", (event, ids: string[]) => {
  requireMain(event);
  registeredPeerIds = Array.isArray(ids) ? ids.slice(0, 5000).map(String).filter((id) => /^\d+$/.test(id)) : [];
  for (const view of views.values()) {
    if (view.webContents.isDestroyed()) continue;
    try { view.webContents.send("tg:registered-peers", { ids: registeredPeerIds }); } catch {}
  }
  return true;
});
ipcMain.on("tg:status", (event, payload) => { if (allowTelegram(event)) send("tg:status", payload); });
ipcMain.on("tg:debug", (event, payload) => { if (allowTelegram(event)) vlog("[tg:debug]", payload); });
ipcMain.on("tg:identity", (event, payload: any) => {
  if (!allowTelegram(event)) return;
  if (payload?.accountId) {
    identities.set(payload.accountId, payload);
    identitySignatures.set(payload.accountId, JSON.stringify(payload));
    vlog(`[identity:preload] ${payload.accountId} ${payload.status} name="${payload.telegramName ?? ""}" user="${payload.telegramUsername ?? ""}" photo=${payload.profilePhoto ? "yes" : "no"}`);
  }
  send("tg:identity", payload);
});

ipcMain.on("crm:notify", (event, payload: any) => {
  if (!isMainSender(event)) return;
  notify(String(payload?.title ?? "OKSCRM alert"), String(payload?.body ?? "New CRM activity"));
});
ipcMain.handle("tg:get-active", (event) => { requireMain(event); return activeId; });
ipcMain.handle("tg:get-unread-counts", (event) => {
  requireMain(event);
  return Object.fromEntries(unreadByAccount);
});
ipcMain.handle("app:show", (event) => { requireMain(event); return showWindow(); });
ipcMain.handle("app:get-version", (event) => { requireMain(event); return app.getVersion(); });
ipcMain.handle("app:get-update-status", (event) => { requireMain(event); return currentUpdateStatus; });
ipcMain.handle("app:check-update", (event) => { requireMain(event); return checkForAppUpdates(false); });
ipcMain.handle("app:install-update", (event) => {
  requireMain(event);
  if (currentUpdateStatus.state !== "downloaded") return false;
  app.isQuitting = true;
  flushAllSessions();
  autoUpdater.quitAndInstall(false, true);
  return true;
});
ipcMain.handle("window:minimize", (event) => { requireMain(event); mainWindow?.minimize(); });
ipcMain.handle("window:maximize", (event) => {
  requireMain(event);
  if (!mainWindow) return false;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
  return mainWindow.isMaximized();
});
ipcMain.handle("window:close", (event) => { requireMain(event); mainWindow?.close(); });
ipcMain.handle("window:is-maximized", (event) => { requireMain(event); return mainWindow?.isMaximized() ?? false; });
