import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  Activity,
  ArrowLeft,
  ArrowUpToLine,
  Bell,
  BellOff,
  Building2,
  Check,
  FileText,
  Globe,
  Info,
  LayoutDashboard,
  LogOut,
  Menu,
  MessageSquareText,
  MoreVertical,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  Phone,
  Plus,
  RefreshCw,
  Search,
  Send,
  Shield,
  Star,
  UserCheck,
  UserPlus,
  Users,
  Wifi,
  X,
} from "lucide-react";
// @ts-expect-error lucide-react typings missing
import { Download, Sun } from "lucide-react";
import { Api, ApiError } from "../lib/api";
import { createClient } from "../lib/auth-client";

type Role = "OWNER" | "AGENT";
type User = { id: string; name: string; role: Role; orgId: string };
type Account = { _id: string; label: string; phoneNumber?: string; status?: string; assignedAgentId?: string | null; telegramUsername?: string; telegramName?: string; profilePhoto?: string; telegramUserId?: string; duplicateOf?: { _id: string; label: string; telegramUsername?: string } | null };
type LeadContact = {
  accountId: string;
  agentId?: string;
  agentName?: string;
  accountTelegramUserId?: string;
  accountUsername?: string;
  accountPhoneNumber?: string;
  lastSeenAt?: string;
};

type Lead = {
  _id: string;
  telegramUserId?: string;
  clientName: string;
  telegramUsername: string;
  phoneNumber: string;
  claimedByAgentId?: string;
  claimedByAgentName: string;
  claimedViaAccountId?: string | null;
  contacts?: LeadContact[];
  leadStage: string;
  preferredLocation: string;
  chosenId?: string;
  notes: string;
  isArchived: boolean;
  updatedAt: string;
};

type OpenChat = {
  accountId: string;
  peerId: string;
  clientName: string;
  telegramUsername?: string;
  phoneNumber?: string;
  detectedAt: number;
};
type Agent = { id: string; name: string; username?: string; isActive: boolean };
type DashboardStats = { byAgent: { _id: string; agentName: string; count: number }[]; byStage: { _id: string; count: number }[]; duplicates: any[] };

const stages = ["NEW", "CONTACTED", "VIEWING", "NEGOTIATING", "CLOSED", "LOST"];
const stageTone: Record<string, string> = { NEW: "tone-new", CONTACTED: "tone-contacted", VIEWING: "tone-viewing", NEGOTIATING: "tone-negotiating", CLOSED: "tone-closed", LOST: "tone-lost" };

const SESSION_KEY = "okscrm_session";
const ACCOUNTS_CACHE_KEY = "okscrm_accounts_cache";
const ACTIVE_ACCOUNT_KEY = "okscrm_active_account";

// The API binds to IPv4. Some Electron/Chromium builds resolve "localhost" to
// IPv6 first and fail with "Failed to fetch", so always target IPv4 loopback.
function normalizeServerUrl(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, "");
  if (!trimmed) return trimmed;
  return trimmed.replace(/^(https?:\/\/)localhost(?=[:/]|$)/i, "$1127.0.0.1");
}

function readCachedAccounts(userId: string): Account[] {
  try {
    const raw = localStorage.getItem(ACCOUNTS_CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (parsed?.userId === userId && Array.isArray(parsed.accounts)) return parsed.accounts;
  } catch {}
  return [];
}

function writeCachedAccounts(userId: string, accounts: Account[]) {
  try { localStorage.setItem(ACCOUNTS_CACHE_KEY, JSON.stringify({ userId, accounts })); } catch {}
}

function readCachedActiveAccount(userId: string): string {
  try {
    const raw = localStorage.getItem(ACTIVE_ACCOUNT_KEY);
    if (!raw) return "";
    const parsed = JSON.parse(raw);
    return parsed?.userId === userId && typeof parsed.accountId === "string" ? parsed.accountId : "";
  } catch { return ""; }
}

function writeCachedActiveAccount(userId: string, accountId: string) {
  try { localStorage.setItem(ACTIVE_ACCOUNT_KEY, JSON.stringify({ userId, accountId })); } catch {}
}

type DuplicateAccountRef = {
  accountId: string;
  label: string;
  agentName?: string;
  telegramUsername?: string;
  phoneNumber?: string;
};

type DuplicateInfo = {
  kind: "OTHER_AGENT" | "SAME_AGENT_OTHER_ACCOUNT" | "ACCOUNT";
  originalAgentName?: string;
  originalAccounts?: DuplicateAccountRef[];
  // Present on two-way notices: the other side learning about a duplicate.
  perspective?: "original";
  actingAgentName?: string;
  actingAccountLabel?: string;
  actingAccountUsername?: string;
  subjectName?: string;
  accountLabel?: string;
  accountUsername?: string;
  accountPhoneNumber?: string;
  otherAccountLabel?: string;
  otherAccountUsername?: string;
  otherAccountPhoneNumber?: string;
};

// Shape returned by /api/leads/lookup-many and used to draw TAKEN/DUP badges.
type DuplicatePeerInfo = {
  kind: "OTHER_AGENT" | "SAME_AGENT_OTHER_ACCOUNT" | string;
  agentName?: string;
  accountLabels?: string[];
  accounts?: { accountId?: string; label?: string; agentName?: string; telegramUsername?: string; phoneNumber?: string }[];
  clientName?: string;
  clientUsername?: string;
};

// "New session (@isuu_7444)" is far more useful than just the CRM label,
// because both copies of one Telegram login often share the same label.
function describeAccount(a: { label?: string; telegramUsername?: string; phoneNumber?: string } | null | undefined): string {
  const label = a?.label?.trim() || "another account";
  const username = (a?.telegramUsername || "").trim().replace(/^@/, "");
  if (username) return `${label} (@${username})`;
  if (a?.phoneNumber) return `${label} (${a.phoneNumber})`;
  return label;
}

function duplicatePeerAccountText(info: DuplicatePeerInfo | null | undefined): string {
  if (!info) return "Unknown account";
  if (info.accounts?.length) return info.accounts.map((a) => describeAccount(a)).join(" / ");
  const labels = (info.accountLabels ?? []).filter(Boolean);
  return labels.length ? labels.join(" / ") : "Unknown account";
}

function describeDuplicate(d: DuplicateInfo): { title: string; body: string } {
  const labels = (d.originalAccounts ?? []).map((a) => describeAccount(a)).filter(Boolean).join(", ");
  if (d.kind === "ACCOUNT") {
    return {
      title: "This Telegram login is added twice",
      body: `Also connected as ${describeAccount({
        label: d.otherAccountLabel,
        telegramUsername: d.otherAccountUsername,
        phoneNumber: d.otherAccountPhoneNumber
      })}. Remove one of the two sessions to avoid duplicate clients.`,
    };
  }
  if (d.kind === "OTHER_AGENT" && d.perspective === "original") {
    return {
      title: "Another agent contacted your client",
      body: `${d.actingAgentName ?? "Another agent"} opened ${d.subjectName ?? "a client you own"}${d.actingAccountLabel ? ` via ${describeAccount({
        label: d.actingAccountLabel,
        telegramUsername: d.actingAccountUsername
      })}` : ""}. You still own this client.`,
    };
  }
  if (d.kind === "SAME_AGENT_OTHER_ACCOUNT") {
    return { title: "Same client in another of your Telegram accounts", body: `This client was already contacted from ${labels || "another account"}. Keep one account per client.` };
  }
  return { title: "Repeat client detected", body: `Already claimed by ${d.originalAgentName ?? "another agent"}${labels ? ` (via ${labels})` : ""}. This conversation is protected.` };
}


function readSession(): { server: string; token: string; user: User } | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed?.token && parsed?.user?.id && parsed?.server) return parsed;
  } catch {}
  return null;
}

const DEFAULT_SERVER = "https://okscrm-no9c.vercel.app";

export default function App() {
  const saved = useMemo(() => readSession(), []);
  const savedServer = saved?.server && !/localhost|127\.0\.0\.1/i.test(saved.server) ? saved.server : DEFAULT_SERVER;
  const [server, setServer] = useState(normalizeServerUrl(savedServer));
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [token, setToken] = useState(saved?.token ?? "");
  const [user, setUser] = useState<User | null>(saved?.user ?? null);
  const [accounts, setAccounts] = useState<Account[]>(() => (saved?.user?.role === "AGENT" ? readCachedAccounts(saved.user.id) : []));
  const [activeAccount, setActiveAccount] = useState(() => (saved?.user?.id ? readCachedActiveAccount(saved.user.id) : ""));
  const activeAccountRef = useRef("");
  const [leads, setLeads] = useState<Lead[]>([]);
  const [selectedLead, setSelectedLead] = useState<Lead | null>(null);
  const [templates, setTemplates] = useState<any[]>([]);
  const [muted, setMuted] = useState(false);
  const [openChats, setOpenChats] = useState<Record<string, OpenChat>>({});
  // Duplicate map per Telegram account (same data that drives TAKEN/DUP badges
  // inside the Telegram chat list). Kept in the CRM renderer so the Chat tab can
  // explain TAKEN chats even when the lead belongs to another agent.
  const [duplicatePeerInfo, setDuplicatePeerInfo] = useState<Record<string, Record<string, DuplicatePeerInfo>>>({});
  const [duplicate, setDuplicate] = useState<any>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const [agents, setAgents] = useState<Agent[]>([]);
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [newAccountLabel, setNewAccountLabel] = useState("");
  const [newAgent, setNewAgent] = useState({ name: "", username: "", password: "" });
  const [ownerTab, setOwnerTab] = useState<"overview" | "agents" | "accounts">("overview");
  const [appVersion, setAppVersion] = useState("");
  const [updateStatus, setUpdateStatus] = useState<{ state: string; version?: string; percent?: number; message?: string }>({ state: "idle" });
  // The server accepts one `lead:lookup_many` per account every 400 ms. A chat
  // list is scanned in 300-peer batches, so queue the batches per account
  // instead of firing them together and having every batch after the first
  // rejected.
  const lookupQueues = useRef(new Map<string, { chain: Promise<void>; lastAt: number }>());
  // Server-load guards: identity PATCHes, peer checks, chat-list lookups and
  // workspace reloads are deduplicated/throttled below so chat activity
  // cannot turn into a request storm against the API rate limit.
  const lastIdentitySentRef = useRef(new Map<string, string>());
  const lastPeerCheckRef = useRef(new Map<string, number>());
  const lastChatListSentRef = useRef(new Map<string, { key: string; at: number }>());
  const lastWorkspaceLoadRef = useRef(0);

  activeAccountRef.current = activeAccount;

  const api = useMemo(() => (token ? new Api(normalizeServerUrl(server), token) : null), [server, token]);

  async function loadAgentWorkspace(a = api) {
    if (!a) return;
    const [accountData, leadData, templateData] = await Promise.all([
      a.request<Account[]>("/api/agent/my-accounts"),
      a.request<Lead[]>("/api/leads"),
      a.request<any[]>("/api/templates"),
    ]);
    setAccounts(accountData);
    setLeads(leadData);
    setTemplates(templateData);
    if (!activeAccount && accountData[0]) setActiveAccount(accountData[0]._id);
    if (user?.id) writeCachedAccounts(user.id, accountData);
    // Clear a stale "same login added twice" banner once the duplicate account
    // was removed/resolved. Other duplicate kinds (client owned by another agent)
    // are independent of the account list and stay until dismissed/refreshed.
    const hasAccountDup = accountData.some((a) => !!(a as any).duplicateOf);
    if (!hasAccountDup) setDuplicate((d: any) => (d?.kind === "ACCOUNT" ? null : d));
    await window.okscrm.setAccounts(accountData);
    const registeredIds = leadData.map((l) => String(l.telegramUserId || "")).filter((id) => /^\d+$/.test(id));
    window.okscrm.setRegisteredPeers(registeredIds).catch(() => {});
  }

  async function loadOwnerWorkspace(a = api) {
    if (!a) return;
    const [agentData, accountData, statData, leadData] = await Promise.all([
      a.request<Agent[]>("/api/owner/agents"),
      a.request<Account[]>("/api/owner/telegram-accounts"),
      a.request<DashboardStats>("/api/owner/dashboard-stats"),
      a.request<Lead[]>("/api/leads?limit=50"),
    ]);
    setAgents(agentData);
    setAccounts(accountData);
    setStats(statData);
    setLeads(leadData);
    await window.okscrm.setAccounts([]); // Owner does not log into Telegram sessions.
  }

  async function loadWorkspace(a = api) {
    if (!a || !user) return;
    try {
      if (user.role === "OWNER") await loadOwnerWorkspace(a);
      else await loadAgentWorkspace(a);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (e instanceof ApiError && e.status === 401) { signOut(); return; }
      setError(msg);
    }
  }

  async function login(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const auth = createClient(normalizeServerUrl(server));
      const result: any = await auth.signIn.username({ username, password });
      if (result.error) {
        const msg = result.error.message || result.error.statusText || (typeof result.error === "string" ? result.error : "");
        throw new Error(msg || `Sign-in failed (${result.error.status || "unknown error"})`);
      }
      const nextToken = result.data?.token;
      if (!nextToken) throw new Error("The server did not return a bearer token.");
      const nextUser = result.data?.user;
      if (!nextUser?.id) throw new Error("The server did not return a user profile.");
      setToken(nextToken);
      setUser(nextUser);
      const sessionData = { server: normalizeServerUrl(server), token: nextToken, user: nextUser };
      localStorage.setItem(SESSION_KEY, JSON.stringify(sessionData));
      window.okscrm.saveSession(sessionData).catch(() => {});
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e || "");
      setError(msg || "Sign-in failed. Check the server URL and your credentials.");
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    if (saved) {
      window.okscrm.saveSession(saved).catch(() => {});
      return;
    }
    let cancelled = false;
    window.okscrm.getSavedSession().then((disk) => {
      if (cancelled || !disk?.token || !disk?.user?.id || !disk?.server) return;
      const normalized = normalizeServerUrl(disk.server);
      localStorage.setItem(SESSION_KEY, JSON.stringify({ ...disk, server: normalized }));
      setServer(normalized);
      setToken(disk.token);
      setUser(disk.user);
      if (disk.user.role === "AGENT") {
        setAccounts(readCachedAccounts(disk.user.id));
        const cachedActive = readCachedActiveAccount(disk.user.id);
        if (cachedActive) setActiveAccount(cachedActive);
      }
    }).catch(() => {});
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const isAgentAuthed = Boolean(user && token && user.role === "AGENT");
    window.okscrm.setAuthState(isAgentAuthed).catch(() => {});
    if (!isAgentAuthed) {
      window.okscrm.setViewBounds(null).catch(() => {});
      if (!user || !token) {
        window.okscrm.setAccounts([]).catch(() => {});
      }
    }
  }, [user, token]);

  useEffect(() => {
    if (!api || !user) return;
    loadWorkspace().catch((e) => setError(e.message));
  }, [api, user]);

  // Restore cached Telegram accounts immediately so sessions open without waiting for the server.
  useEffect(() => {
    if (!user || user.role !== "AGENT") return;
    const cached = readCachedAccounts(user.id);
    if (!cached.length) return;
    window.okscrm.setAccounts(cached).catch(() => {});
    const cachedActive = readCachedActiveAccount(user.id);
    if (cachedActive && cached.some((a) => a._id === cachedActive)) {
      setActiveAccount((prev) => prev || cachedActive);
      window.okscrm.activateAccount(cachedActive).catch(() => {});
    } else if (!activeAccount && cached[0]) {
      setActiveAccount(cached[0]._id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id, user?.role]);

  useEffect(() => {
    if (user?.id && activeAccount) writeCachedActiveAccount(user.id, activeAccount);
  }, [user?.id, activeAccount]);

  useEffect(() => {
    const offError = window.okscrm.on("app:error", (value) => setError(String(value)));
    const offMuted = window.okscrm.on("notifications:muted", (value) => setMuted(Boolean(value)));
    const offUpdate = window.okscrm.on("app:update-status", (value) => {
      if (!value) return;
      setUpdateStatus(value);
      if (value.state === "up-to-date" && value.message) {
        setNotice(value.message);
        window.setTimeout(() => setNotice(""), 3500);
      } else if (value.state === "error" && value.message) {
        setError(`Update failed: ${value.message}`);
      }
    });
    window.okscrm.getAppVersion().then((v) => setAppVersion(v)).catch(() => {});
    window.okscrm.getUpdateStatus().then((st) => st && setUpdateStatus(st)).catch(() => {});
    return () => { offError(); offMuted(); offUpdate(); };
  }, []);

  useEffect(() => {
    if (!api || !user) return;
    const offIdentity = window.okscrm.on("tg:identity", async (payload: any) => {
      if (!payload?.accountId) return;
      const isOnline = payload.status === "ONLINE";
      // Identity arrives from two sources (preload + main-process script) and a
      // transient OFFLINE (page reload, login-screen flash) must not wipe a
      // known identity — that made logged-in sessions flip back to
      // "New session / Not connected". Merge: only overwrite with non-empty
      // values, and only the status changes on OFFLINE.
      setAccounts((prev) => prev.map((a) => {
        if (a._id !== payload.accountId) return a;
        if (!isOnline) return { ...a, status: "OFFLINE" };
        return {
          ...a,
          status: "ONLINE",
          telegramUserId: payload.telegramUserId || a.telegramUserId || "",
          telegramName: payload.telegramName || a.telegramName || "",
          telegramUsername: payload.telegramUsername || a.telegramUsername || "",
          phoneNumber: payload.phoneNumber || a.phoneNumber || "",
          profilePhoto: payload.profilePhoto || a.profilePhoto || "",
        };
      }));
      try {
        // Never PATCH empty identity fields: an empty string would erase the
        // stored Telegram user id / username / phone on the server.
        const body: Record<string, string> = { status: isOnline ? "ONLINE" : "OFFLINE" };
        if (isOnline) {
          if (payload.telegramUserId) body.telegramUserId = String(payload.telegramUserId);
          if (payload.telegramUsername) body.telegramUsername = String(payload.telegramUsername);
          if (payload.telegramName) body.telegramName = String(payload.telegramName);
          if (payload.phoneNumber) body.phoneNumber = String(payload.phoneNumber);
          if (payload.profilePhoto) body.profilePhoto = String(payload.profilePhoto);
        }
        // Identity is reported by two sources and on every reconnect; only
        // PATCH when something actually changed since the last send.
        const signature = JSON.stringify(body);
        if (lastIdentitySentRef.current.get(payload.accountId) === signature) return;
        lastIdentitySentRef.current.set(payload.accountId, signature);
        await api.request(`/api/agent/telegram-accounts/${payload.accountId}`, {
          method: "PATCH",
          body: JSON.stringify(body)
        }).then((saved: any) => {
          if (saved?.duplicateOf) {
            setDuplicate({
              kind: "ACCOUNT",
              accountLabel: saved.label,
              accountUsername: saved.telegramUsername || "",
              otherAccountLabel: saved.duplicateOf.label,
              otherAccountUsername: saved.duplicateOf.telegramUsername || ""
            });
          } else if (saved) {
            // The login is no longer a duplicate — clear the stale banner.
            setDuplicate((d: any) => (d?.kind === "ACCOUNT" ? null : d));
          }
          if (saved) setAccounts((prev) => prev.map((a) => a._id === saved._id ? { ...a, duplicateOf: saved.duplicateOf ?? null } : a));
        });
      } catch {
        // Allow the next identity report to retry a failed PATCH.
        lastIdentitySentRef.current.delete(payload.accountId);
      }
    });
    return () => { offIdentity(); };
  }, [api, user]);

  const lastCheckedPeer = useRef("");

  // Duplicate detection (HTTP, no websocket). Each Telegram view reports the
  // open chat and the chat list; the server compares and returns the result.
  useEffect(() => {
    if (!api || !user || user.role !== "AGENT") return;

    const offPeer = window.okscrm.on("tg:peer-detected", async (peer) => {
      if (!peer?.peerId || !peer?.accountId) return;
      try {
        const accountId = String(peer.accountId);
        const peerKey = `${accountId}:${peer.peerId}`;
        // Peer reports re-fire on every incoming message in the open chat.
        // The claim/duplicate answer cannot change that fast, so check the
        // same peer at most once per 10 seconds per account.
        const checkKey = `${peerKey}:${peer.isArchived ? "archived" : "open"}`;
        const now = Date.now();
        if (now - (lastPeerCheckRef.current.get(checkKey) ?? 0) < 10_000) return;
        lastPeerCheckRef.current.set(checkKey, now);
        const isActiveView = accountId === activeAccountRef.current;
        if (isActiveView && lastCheckedPeer.current !== peerKey) setDuplicate(null);
        // Remember the open conversation per account so the right-rail Chat
        // Info button always reflects the chat that is actually open.
        setOpenChats((prev) => ({
          ...prev,
          [accountId]: {
            accountId,
            peerId: String(peer.peerId),
            clientName: String(peer.clientName || "Telegram contact"),
            telegramUsername: String(peer.telegramUsername || ""),
            phoneNumber: String(peer.phoneNumber || ""),
            detectedAt: Date.now(),
          },
        }));
        const result: any = await api.request("/api/leads/check-or-claim", {
          method: "POST",
          body: JSON.stringify({
            telegramUserId: peer.peerId,
            telegramUsername: peer.telegramUsername,
            phoneNumber: peer.phoneNumber,
            clientName: peer.clientName || "Telegram contact",
            accountId,
            isArchived: peer.isArchived,
          })
        });
        if (result?.error) { setError(String(result.error)); return; }
        // Update the per-account duplicate map immediately, so the Chat tab
        // knows who owns a TAKEN conversation even before the next chat scan.
        setDuplicatePeerInfo((prev) => {
          const accountMap = { ...(prev[accountId] ?? {}) };
          if (result?.isDuplicate && result?.kind !== "ACCOUNT") {
            accountMap[String(peer.peerId)] = {
              kind: result.kind || "OTHER_AGENT",
              agentName: result.originalAgentName || result.lead?.claimedByAgentName || "",
              accountLabels: (result.originalAccounts ?? []).map((a: any) => a?.label).filter(Boolean),
              accounts: result.originalAccounts ?? [],
              clientName: result.lead?.clientName || peer.clientName || "",
              clientUsername: result.lead?.telegramUsername || peer.telegramUsername || "",
            };
          } else {
            delete accountMap[String(peer.peerId)];
          }
          return { ...prev, [accountId]: accountMap };
        });
        if (accountId === activeAccountRef.current) {
          lastCheckedPeer.current = peerKey;
          if (result?.isDuplicate) setDuplicate({ ...result, telegramUserId: String(peer.peerId) });
          else setDuplicate(null);
          // Never open another agent's record as if it belonged to this agent.
          if (result?.lead && !(result.isDuplicate && !result.isOwnLead)) setSelectedLead(result.lead);
        }
        // A full workspace reload is 3 HTTP requests; doing it after every
        // peer check was the fastest way to hit the API rate limit. Reload
        // immediately only when something new was claimed, else at most
        // once per 20 seconds.
        if (result?.isNewLead || result?.isReclaimed || Date.now() - lastWorkspaceLoadRef.current > 20_000) {
          lastWorkspaceLoadRef.current = Date.now();
          loadWorkspace().catch(() => {});
        }
      } catch (e) { setError(String(e)); }
    });

    // Badge duplicates in each account's chat list and auto-import chats as leads.
    const offList = window.okscrm.on("tg:chatlist-peers", (payload: any) => {
      if (!payload?.accountId) return;
      const peers = Array.isArray(payload.peers) && payload.peers.length
        ? payload.peers
        : Array.isArray(payload.peerIds) ? payload.peerIds.map((id: string) => ({ telegramUserId: id })) : [];
      if (!peers.length) return;
      const accountId = String(payload.accountId);
      // DOM and IndexedDB scans report the same list, and forced re-scans
      // repeat it unchanged. Send an identical list at most once per 45s;
      // any new/changed peer changes the key and goes through immediately.
      const listKey = peers.map((p: any) => `${p.telegramUserId}:${p.telegramUsername || ""}:${p.phoneNumber || ""}`).join(",");
      const lastList = lastChatListSentRef.current.get(accountId);
      if (lastList && lastList.key === listKey && Date.now() - lastList.at < 45_000) return;
      lastChatListSentRef.current.set(accountId, { key: listKey, at: Date.now() });
      const requestBody = {
        accountId,
        autoImport: true,
        peers: peers.map((p: any) => ({ telegramUserId: String(p.telegramUserId || ""), telegramUsername: String(p.telegramUsername || ""), phoneNumber: String(p.phoneNumber || ""), clientName: String(p.clientName || "") }))
      };
      const scannedIds = Array.isArray(payload.peerIds) && payload.peerIds.length
        ? payload.peerIds.map((id: unknown) => String(id))
        : peers.map((p: any) => String(p.telegramUserId || "")).filter(Boolean);

      const queues = lookupQueues.current;
      const queue = queues.get(accountId) ?? { chain: Promise.resolve(), lastAt: 0 };
      queues.set(accountId, queue);
      queue.chain = queue.chain.then(async () => {
        const wait = 420 - (Date.now() - queue.lastAt);
        if (wait > 0) await new Promise((resolve) => window.setTimeout(resolve, wait));
        try {
          const result: any = await api.request("/api/leads/lookup-many", {
            method: "POST",
            body: JSON.stringify(requestBody)
          });
          if (!result?.error && (result?.duplicates || Array.isArray(result?.registeredIds))) {
            window.okscrm.setDuplicatePeers(
              accountId,
              result?.duplicates ?? {},
              Array.isArray(result?.registeredIds) ? result.registeredIds : [],
              scannedIds
            ).catch(() => {});
            // Surface duplicates found during chat-list scan (not only when a chat
            // is opened). Show a summary for the active account so the agent is warned.
            const dupMap = (result?.duplicates ?? {}) as Record<string, DuplicatePeerInfo>;
            // Mirror the map used by the Telegram badges for the Chat tab.
            setDuplicatePeerInfo((prev) => {
              const accountMap = { ...(prev[accountId] ?? {}) };
              for (const scannedId of scannedIds) delete accountMap[scannedId];
              for (const [peerId, info] of Object.entries(dupMap)) accountMap[peerId] = info;
              return { ...prev, [accountId]: accountMap };
            });
            const dupIds = Object.keys(dupMap);
            if (accountId === activeAccountRef.current && dupIds.length > 0) {
              const first = dupMap[dupIds[0]];
              setDuplicate((prev: any) => {
                // Don't override a specific open-chat duplicate or an account-login warning.
                if (prev?.kind === "ACCOUNT") return prev;
                if (prev?.telegramUserId && dupMap[String(prev.telegramUserId)]) return prev;
                return {
                  kind: first?.kind || "OTHER_AGENT",
                  originalAgentName: first?.agentName,
                  originalAccounts: first?.accounts || [],
                  subjectName: dupIds.length === 1
                    ? (first?.clientName || "A client")
                    : `${dupIds.length} clients in this chat list`,
                  telegramUsername: first?.clientUsername || "",
                  telegramUserId: dupIds.length === 1 ? dupIds[0] : "",
                };
              });
            }
          }
          const imported = Number(result?.imported) || 0;
          if (imported > 0) {
            setNotice(`Auto-imported ${imported} chat${imported === 1 ? "" : "s"}`);
            window.setTimeout(() => setNotice(""), 4000);
            loadWorkspace().catch(() => {});
          }
        } catch {
          // A failed lookup must not stop the next batch from running.
        } finally {
          queue.lastAt = Date.now();
        }
      });
    });

    return () => { offPeer(); offList(); };
  }, [api, user]);

  // Realtime owner push alerts removed (HTTP-only / Vercel hosting).

  async function updateLead(field: string, value: string | boolean) {
    if (!api || !selectedLead) return;
    const updated = await api.request<Lead>(`/api/leads/${selectedLead._id}`, { method: "PATCH", body: JSON.stringify({ [field]: value }) });
    setSelectedLead(updated);
    setLeads((items) => items.map((item) => (item._id === updated._id ? updated : item)));
  }

  async function addAccount() {
    if (!api || !newAccountLabel.trim()) return;
    try {
      await api.request("/api/owner/telegram-accounts", { method: "POST", body: JSON.stringify({ label: newAccountLabel.trim() }) });
      setNewAccountLabel("");
      await loadOwnerWorkspace();
    } catch (e) { setError(e instanceof Error ? e.message : "Failed to add account"); }
  }

  async function addAgent() {
    if (!api) return;
    if (!newAgent.name.trim() || !newAgent.username.trim() || !newAgent.password) { setError("Name, username, and password are required."); return; }
    if (newAgent.password.length < 12) { setError("Password must be at least 12 characters."); return; }
    try {
      await api.request("/api/owner/agents", { method: "POST", body: JSON.stringify(newAgent) });
      setNewAgent({ name: "", username: "", password: "" });
      await loadOwnerWorkspace();
    } catch (e) { setError(e instanceof Error ? e.message : "Failed to create agent"); }
  }

  async function assignAccount(accountId: string, assignedAgentId: string) {
    if (!api) return;
    try {
      await api.request(`/api/owner/telegram-accounts/${accountId}/assign`, {
        method: "PATCH",
        body: JSON.stringify({ assignedAgentId: assignedAgentId || null }),
      });
      await loadOwnerWorkspace();
    } catch (e) { setError(e instanceof Error ? e.message : "Failed to assign account"); }
  }

  async function toggleAgentStatus(id: string, isActive: boolean) {
    if (!api) return;
    try {
      await api.request(`/api/owner/agents/${id}/status`, { method: "PATCH", body: JSON.stringify({ isActive }) });
      await loadOwnerWorkspace();
    } catch (e) { setError(e instanceof Error ? e.message : "Failed to update agent"); }
  }

  async function addAgentAccount() {
    if (!api) return;
    try {
      const created = await api.request<Account>("/api/agent/telegram-accounts", {
        method: "POST",
        body: JSON.stringify({ label: "New session" }),
      });
      await loadAgentWorkspace();
      if (created?._id) {
        setActiveAccount(created._id);
        await window.okscrm.activateAccount(created._id);
      }
    } catch (e) { setError(e instanceof Error ? e.message : "Failed to add Telegram session"); }
  }

  async function deleteAgentAccount(id: string) {
    if (!api) return;
    if (!confirm("Delete this Telegram session?")) return;
    try {
      await window.okscrm.shutdownAccount(id).catch(() => {});
      await api.request(`/api/agent/telegram-accounts/${id}`, { method: "DELETE" });
      if (activeAccount === id) setActiveAccount("");
      // The deleted session may have been the one named in the "same login added
      // twice" banner; drop it now so it doesn't linger until the next refresh.
      setDuplicate((d: any) => (d?.kind === "ACCOUNT" ? null : d));
      await loadAgentWorkspace();
    } catch (e) { setError(e instanceof Error ? e.message : "Failed to delete Telegram session"); }
  }

  function signOut() {
    // Best-effort server-side revoke so the bearer token cannot be replayed
    // after the local session is cleared.
    api?.request("/api/auth/sign-out", { method: "POST", body: "{}" }).catch(() => {});
    localStorage.removeItem(SESSION_KEY);
    window.okscrm.clearSession().catch(() => {});
    setToken(""); setUser(null); setLeads([]); setAccounts([]); setSelectedLead(null); setStats(null); setAgents([]); setOpenChats({}); setDuplicatePeerInfo({});
    window.okscrm.setAuthState(false).catch(() => {});
    window.okscrm.setAccounts([]).catch(() => {});
    window.okscrm.setViewBounds(null).catch(() => {});
  }

  async function addTemplate(title: string, content: string) {
    if (!api) return;
    const created = await api.request<any>("/api/templates", {
      method: "POST",
      body: JSON.stringify({ title, content }),
    });
    setTemplates((prev) => [created, ...prev]);
  }

  if (!user || !token) {
    return <div className="login-shell">
      <section className="login-hero">
        <div className="brand-mark"><Building2 size={20} /></div>
        <p className="eyebrow">OKSCRM / REAL ESTATE OPERATIONS</p>
        <h1>Lead ownership,<br /><span>without the chaos.</span></h1>
        <p className="hero-copy">A focused workspace for Telegram-based real estate teams. Owners manage the operation. Agents handle conversations and claim leads.</p>
        <div className="hero-points">
          <div><Shield size={16} /><span>Organization-scoped access</span></div>
          <div><MessageSquareText size={16} /><span>Isolated Telegram sessions</span></div>
          <div><Activity size={16} /><span>Real-time lead protection</span></div>
        </div>
      </section>
      <form className="login-card" onSubmit={login}>
        <div className="login-head"><div className="brand-mark small"><Building2 size={16} /></div><div><b>OKSCRM</b><small>Workspace sign-in</small></div></div>
        <label>Server URL<input value={server} onChange={(e) => setServer(e.target.value)} required /></label>
        <label>Username<input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" required /></label>
        <label>Password<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required /></label>
        <button className="btn-primary" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
        {error && <div className="inline-error">{error}</div>}
        <p className="login-note">Use the credentials provided by your organization owner.{appVersion ? ` · v${appVersion}` : ""}</p>
        {updateStatus.state === "downloaded" && (
          <button type="button" className="btn-ghost" onClick={() => window.okscrm.installUpdate().catch(() => {})}>
            <Download size={14} /> Restart to install v{updateStatus.version || "update"}
          </button>
        )}
      </form>
    </div>;
  }

  const filteredLeads = leads.filter((l) => `${l.clientName} ${l.telegramUsername} ${l.phoneNumber}`.toLowerCase().includes(query.toLowerCase()));
  const active = accounts.find((a) => a._id === activeAccount);

  if (user.role === "AGENT") {
    return (
      <AgentWorkspace
        user={user}
        accounts={accounts}
        active={active}
        activeAccount={activeAccount}
        leads={filteredLeads}
        allLeads={leads}
        allLeadsCount={leads.length}
        openChat={activeAccount ? openChats[activeAccount] ?? null : null}
        openChatPeerInfo={activeAccount && openChats[activeAccount] ? duplicatePeerInfo[activeAccount]?.[openChats[activeAccount].peerId] ?? null : null}
        selectedLead={selectedLead}
        setSelectedLead={setSelectedLead}
        updateLead={updateLead}
        templates={templates}
        onAddTemplate={addTemplate}
        query={query}
        setQuery={setQuery}
        muted={muted}
        onToggleMute={async () => setMuted(await window.okscrm.setMuted(!muted))}
        duplicate={duplicate}
        onDismissDuplicate={() => setDuplicate(null)}
        onShowAccountDuplicate={(acc) => setDuplicate({
          kind: "ACCOUNT",
          accountLabel: acc.label,
          accountUsername: acc.telegramUsername || "",
          otherAccountLabel: acc.duplicateOf?.label,
          otherAccountUsername: acc.duplicateOf?.telegramUsername || ""
        })}
        error={error}
        onDismissError={() => setError("")}
        notice={notice}
        onDismissNotice={() => setNotice("")}
        onRefresh={() => loadWorkspace().catch((e) => setError(e.message))}
        onActivate={(id) => { setActiveAccount(id); window.okscrm.activateAccount(id); }}
        onSignOut={signOut}
        onAddAccount={addAgentAccount}
        onDeleteAccount={deleteAgentAccount}
        appVersion={appVersion}
        updateStatus={updateStatus}
        onCheckUpdate={() => window.okscrm.checkForUpdates().catch(() => {})}
        onInstallUpdate={() => window.okscrm.installUpdate().catch(() => {})}
      />
    );
  }

  return <div className="app-shell">
    <aside className="rail">
      <div className="rail-logo"><Building2 size={20} /></div>
      <div className="rail-group">
        <button className="rail-account active" title="Owner dashboard" onClick={() => setOwnerTab("overview")}><LayoutDashboard size={18} /></button>
      </div>
      <div className="rail-footer">
        <button className="rail-btn" title={muted ? "Unmute notifications" : "Mute notifications"} onClick={async () => setMuted(await window.okscrm.setMuted(!muted))}>{muted ? <BellOff size={18} /> : <Bell size={18} />}</button>
        <button className="rail-btn" title="Sign out" onClick={signOut}><LogOut size={18} /></button>
      </div>
    </aside>

    <main className="main-area">
      <header className="topbar window-drag">
        <div>
          <p className="eyebrow">OWNER CONTROL CENTER</p>
          <h1>Operations overview</h1>
        </div>
        <div className="topbar-actions">
          <UpdateActionButton appVersion={appVersion} updateStatus={updateStatus} onCheck={() => window.okscrm.checkForUpdates().catch(() => {})} onInstall={() => window.okscrm.installUpdate().catch(() => {})} />
          <button className="btn-ghost no-drag" onClick={() => loadWorkspace().catch((e) => setError(e.message))}><RefreshCw size={15} /> Refresh</button>
          <div className="user-chip no-drag"><div className="avatar">{user.name.slice(0, 1).toUpperCase()}</div><div><b>{user.name}</b><small>{user.role}</small></div></div>
          <div className="window-controls no-drag" aria-label="Window controls">
            <button className="win-btn" title="Minimize" onClick={() => window.okscrm.windowMinimize?.()}>–</button>
            <button className="win-btn" title="Maximize" onClick={() => window.okscrm.windowMaximize?.()}>□</button>
            <button className="win-btn win-close" title="Close" onClick={() => window.okscrm.windowClose?.()}>✕</button>
          </div>
        </div>
      </header>

      {duplicate && <div className="banner-warn"><div><b>{describeDuplicate(duplicate).title}</b><span>{describeDuplicate(duplicate).body}</span></div><button onClick={() => setDuplicate(null)}><X size={16} /></button></div>}

      <OwnerView
        ownerTab={ownerTab} setOwnerTab={setOwnerTab}
        stats={stats} agents={agents} accounts={accounts} leads={filteredLeads}
        newAgent={newAgent} setNewAgent={setNewAgent} addAgent={addAgent}
        newAccountLabel={newAccountLabel} setNewAccountLabel={setNewAccountLabel} addAccount={addAccount}
        assignAccount={assignAccount}
        toggleAgentStatus={toggleAgentStatus}
      />
    </main>

    {error && <div className="toast-error" onClick={() => setError("")}><span>{error}</span><X size={15} /></div>}
    {notice && <div className="toast-info" onClick={() => setNotice("")}><span>{notice}</span><X size={15} /></div>}
  </div>;
}

function OwnerView(props: {
  ownerTab: "overview" | "agents" | "accounts"; setOwnerTab: (t: "overview" | "agents" | "accounts") => void;
  stats: DashboardStats | null; agents: Agent[]; accounts: Account[]; leads: Lead[];
  newAgent: { name: string; username: string; password: string }; setNewAgent: (v: any) => void; addAgent: () => void;
  newAccountLabel: string; setNewAccountLabel: (v: string) => void; addAccount: () => void;
  assignAccount: (accountId: string, agentId: string) => void;
  toggleAgentStatus: (id: string, isActive: boolean) => void;
}) {
  const { ownerTab, setOwnerTab, stats, agents, accounts, leads, newAgent, setNewAgent, addAgent, newAccountLabel, setNewAccountLabel, addAccount, assignAccount, toggleAgentStatus } = props;
  const totalLeads = stats?.byStage.reduce((s, x) => s + x.count, 0) ?? leads.length;
  return <div className="owner-layout">
    <nav className="owner-tabs">
      {([["overview", "Overview", LayoutDashboard], ["agents", "Agents", Users], ["accounts", "Telegram Accounts", MessageSquareText]] as const).map(([id, label, Icon]) => (
        <button key={id} className={ownerTab === id ? "active" : ""} onClick={() => setOwnerTab(id)}><Icon size={16} />{label}</button>
      ))}
    </nav>

    {ownerTab === "overview" && <div className="owner-grid">
      <section className="panel stat-panel">
        <div className="stat-card"><span className="stat-label">Active leads</span><b>{totalLeads}</b></div>
        <div className="stat-card"><span className="stat-label">Agents</span><b>{agents.length}</b></div>
        <div className="stat-card"><span className="stat-label">Telegram accounts</span><b>{accounts.length}</b></div>
        <div className="stat-card"><span className="stat-label">Duplicate alerts</span><b>{stats?.duplicates.length ?? 0}</b></div>
      </section>
      <section className="panel">
        <div className="panel-head"><div><p className="eyebrow">PIPELINE</p><h2>Leads by stage</h2></div></div>
        <div className="stage-bars">{stages.map((s) => { const count = stats?.byStage.find((x) => x._id === s)?.count ?? 0; const pct = totalLeads ? Math.max(6, (count / totalLeads) * 100) : 6; return <div key={s} className="stage-bar-row"><span>{s}</span><div className="bar"><i style={{ width: `${pct}%` }} /></div><b>{count}</b></div>; })}</div>
      </section>
      <section className="panel">
        <div className="panel-head"><div><p className="eyebrow">TEAM</p><h2>Agent performance</h2></div></div>
        <div className="table-like">{(stats?.byAgent ?? []).length ? stats!.byAgent.map((a) => <div key={a._id} className="table-row"><span>{a.agentName || "Agent"}</span><b>{a.count} leads</b></div>) : <p className="muted">No claimed leads yet.</p>}</div>
      </section>
      <section className="panel">
        <div className="panel-head"><div><p className="eyebrow">SAFETY</p><h2>Recent duplicate alerts</h2></div></div>
        <div className="table-like">{(stats?.duplicates ?? []).slice(0, 6).map((d: any, i: number) => <div key={d._id ?? i} className="table-row"><span>{d.attemptedByAgentName} → {d.subjectName || "Lead"}</span><small className="muted">{d.kind === "ACCOUNT" ? `Same login as ${(d.originalAccountLabels ?? []).join(", ")}` : d.kind === "SAME_AGENT_OTHER_ACCOUNT" ? `Own accounts: ${(d.originalAccountLabels ?? []).join(", ")}` : `Owner: ${d.originalAgentName || "original agent"}`}</small></div>)}{!(stats?.duplicates?.length) && <p className="muted">No duplicate alerts.</p>}</div>
      </section>
      <section className="panel wide-panel">
        <div className="panel-head"><div><p className="eyebrow">RECENT LEADS</p><h2>Latest activity</h2></div></div>
        <div className="table-like">{leads.slice(0, 8).map((l) => <div key={l._id} className="table-row"><div><b className="row-title">{l.clientName}</b><small className="muted">{l.claimedByAgentName || "Unclaimed"}</small></div><span className={`stage-pill ${stageTone[l.leadStage] || ""}`}>{l.leadStage}</span></div>)}{!leads.length && <p className="muted">No leads yet.</p>}</div>
      </section>
    </div>}

    {ownerTab === "agents" && <section className="panel">
      <div className="panel-head"><div><p className="eyebrow">TEAM MANAGEMENT</p><h2>Agents</h2></div></div>
      <div className="form-grid">
        <label>Full name<input value={newAgent.name} onChange={(e) => setNewAgent({ ...newAgent, name: e.target.value })} placeholder="Agent name" /></label>
        <label>Username<input value={newAgent.username} onChange={(e) => setNewAgent({ ...newAgent, username: e.target.value })} placeholder="agent.username" /></label>
        <label>Temporary password<input type="password" value={newAgent.password} onChange={(e) => setNewAgent({ ...newAgent, password: e.target.value })} placeholder="12+ characters" /></label>
        <div className="form-actions"><button className="btn-primary" onClick={addAgent}><UserPlus size={15} /> Create agent</button></div>
      </div>
      <div className="table-like">{agents.map((a) => <div key={a.id} className="table-row"><div><b className="row-title">{a.name}</b><small className="muted">@{a.username || "—"}</small></div><div className="row-actions"><span className={`status-pill ${a.isActive ? "ok" : "off"}`}>{a.isActive ? "Active" : "Suspended"}</span><button className="btn-ghost" onClick={() => toggleAgentStatus(a.id, !a.isActive)}>{a.isActive ? "Suspend" : "Activate"}</button></div></div>)}{!agents.length && <p className="muted">No agents yet. Create one so they can log in and handle Telegram conversations.</p>}</div>
    </section>}

    {ownerTab === "accounts" && <section className="panel">
      <div className="panel-head"><div><p className="eyebrow">TELEGRAM ACCOUNTS</p><h2>Account profiles & assignment</h2></div><p className="head-note"><Shield size={14} /> Owners manage assignments. Agents sign in to Telegram themselves.</p></div>
      <div className="form-grid compact">
        <label>Account label<input value={newAccountLabel} onChange={(e) => setNewAccountLabel(e.target.value)} placeholder="e.g. Sales Line 1" /></label>
        <div className="form-actions"><button className="btn-primary" onClick={addAccount}><Plus size={15} /> Add account profile</button></div>
      </div>
      <div className="table-like">{accounts.map((acc) => <div key={acc._id} className="table-row account-row">
        <div><b className="row-title">{acc.label}</b><small className="muted">{acc.phoneNumber || "No phone detected yet"} · {acc.status || "OFFLINE"}</small></div>
        <label className="assign-select">Assigned agent
          <select value={acc.assignedAgentId ?? ""} onChange={(e) => assignAccount(acc._id, e.target.value)}>
            <option value="">Unassigned</option>
            {agents.filter((a) => a.isActive).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </label>
      </div>)}{!accounts.length && <p className="muted">No Telegram account profiles yet. Add a profile, assign it to an agent, then the agent signs in from their workspace.</p>}</div>
    </section>}
  </div>;
}

const avatarColors = ["#e55373", "#7c6ae6", "#3390ec", "#22a06b", "#e08b26", "#0ea5e9"];
function pickColor(seed: string) {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  return avatarColors[hash % avatarColors.length];
}

function initials(name: string) {
  const parts = name.trim().split(/\s+/);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return (name.trim().slice(0, 2) || "?").toUpperCase();
}

type DrawerTab = "leads" | "profile" | "chat" | "templates" | "session";

function isAccountLoggedIn(acc?: Account) {
  if (!acc) return false;
  return acc.status === "ONLINE" || !!acc.telegramUserId || !!acc.telegramName || !!acc.telegramUsername || !!acc.profilePhoto;
}

function accountDisplayName(acc?: Account) {
  if (!acc) return "New session";
  if (!isAccountLoggedIn(acc)) return "New session";
  return acc.telegramName || (acc.telegramUsername ? `@${acc.telegramUsername}` : "Telegram Connected");
}

// Resolve the Telegram accounts through which a lead was seen. Older leads only
// store `claimedViaAccountId`, newer ones carry the full contacts list.
function contactAccountLabels(lead: Lead, accounts: Account[]): string[] {
  const contacts: LeadContact[] = lead.contacts?.length
    ? lead.contacts
    : lead.claimedViaAccountId
      ? [{ accountId: String(lead.claimedViaAccountId) }]
      : [];
  const labels = contacts.map((contact) => {
    const account = accounts.find((a) => String(a._id) === String(contact.accountId));
    const label = account?.label || "";
    const username = (contact.accountUsername || account?.telegramUsername || "").replace(/^@/, "");
    const phone = contact.accountPhoneNumber || account?.phoneNumber || "";
    return [label, username ? `@${username}` : "", phone].filter(Boolean).join(" · ");
  });
  return Array.from(new Set(labels.filter(Boolean)));
}

function leadAccountSummary(lead: Lead, accounts: Account[]): string {
  const labels = contactAccountLabels(lead, accounts);
  return labels.length ? labels.join(" / ") : "Unknown account";
}

// CRM duplicate heart with a real hover popup (the native title attribute was
// too small and showed no account/claimer information).
function DuplicateHeart({ lead, others, accounts }: { lead: Lead; others: Lead[]; accounts: Account[] }) {
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const hideTimer = useRef<number | null>(null);
  const heartRef = useRef<HTMLSpanElement | null>(null);

  const open = () => {
    if (hideTimer.current) { window.clearTimeout(hideTimer.current); hideTimer.current = null; }
    const rect = heartRef.current?.getBoundingClientRect();
    if (!rect) return;
    const width = Math.min(340, window.innerWidth - 16);
    const rows = Math.min(1 + others.length, 4);
    const height = 52 + rows * 76;
    let left = rect.right - width;
    if (left < 8) left = 8;
    if (left + width > window.innerWidth - 8) left = window.innerWidth - width - 8;
    let top = rect.bottom + 8;
    if (top + height > window.innerHeight - 8) top = Math.max(8, rect.top - height - 8);
    setPos({ top, left });
  };

  const close = () => {
    if (hideTimer.current) window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => setPos(null), 140);
  };

  useEffect(() => () => { if (hideTimer.current) window.clearTimeout(hideTimer.current); }, []);

  const rows = [lead, ...others];

  return (
    <>
      <span
        ref={heartRef}
        className="dup-heart"
        role="img"
        aria-label="Duplicate client — hover for claimer and account"
        onMouseEnter={open}
        onMouseLeave={close}
      >❤️</span>
      {pos && createPortal(
        <div className="lead-dup-pop" style={{ top: pos.top, left: pos.left }} role="tooltip" onMouseEnter={open} onMouseLeave={close}>
          <div className="lead-dup-pop-head">
            <span>❤ Duplicate client</span>
            <small>Same Telegram ID, username or phone number</small>
          </div>
          <div className="lead-dup-pop-list">
            {rows.map((row, index) => (
              <div key={row._id} className={`lead-dup-pop-row ${index === 0 ? "self" : ""}`}>
                <div className="lead-dup-pop-name">
                  <b>{row.clientName}</b>
                  {index === 0 && <em>this lead</em>}
                </div>
                <div className="lead-dup-pop-meta"><Shield size={12} /> Claimed by <b>{row.claimedByAgentName || "Unknown"}</b></div>
                <div className="lead-dup-pop-meta"><Globe size={12} /> Account <b>{leadAccountSummary(row, accounts)}</b></div>
              </div>
            ))}
          </div>
        </div>,
        document.body
      )}
    </>
  );
}

function UpdateActionButton({
  appVersion,
  updateStatus,
  onCheck,
  onInstall,
  compact = false,
}: {
  appVersion: string;
  updateStatus: { state: string; version?: string; percent?: number; message?: string };
  onCheck: () => void;
  onInstall: () => void;
  compact?: boolean;
}) {
  const cls = compact ? "agent-sync-pill no-drag" : "btn-ghost no-drag";
  if (updateStatus.state === "downloaded") {
    return (
      <button type="button" className={cls} style={{ color: "#4ade80", cursor: "pointer" }} onClick={onInstall} title="Restart OKSCRM to apply update">
        <Download size={13} /> Restart to update{updateStatus.version ? ` (v${updateStatus.version})` : ""}
      </button>
    );
  }
  if (updateStatus.state === "downloading") {
    return (
      <span className={cls} title="Downloading OTA update">
        <Download size={13} /> Updating {updateStatus.percent ?? 0}%
      </span>
    );
  }
  if (updateStatus.state === "checking" || updateStatus.state === "available") {
    return (
      <span className={cls} title="Checking for updates">
        <RefreshCw size={13} /> Checking…
      </span>
    );
  }
  return (
    <button type="button" className={cls} style={{ cursor: "pointer" }} onClick={onCheck} title="Check for OTA updates">
      <Download size={13} /> {appVersion ? `v${appVersion}` : "Updates"}
    </button>
  );
}

function AgentWorkspace(props: {
  user: User;
  accounts: Account[];
  active?: Account;
  activeAccount: string;
  leads: Lead[];
  allLeads: Lead[];
  allLeadsCount: number;
  openChat: OpenChat | null;
  openChatPeerInfo: DuplicatePeerInfo | null;
  selectedLead: Lead | null;
  setSelectedLead: (l: Lead | null) => void;
  updateLead: (field: string, value: string | boolean) => void;
  templates: any[];
  onAddTemplate: (title: string, content: string) => Promise<void>;
  query: string;
  setQuery: (v: string) => void;
  muted: boolean;
  onToggleMute: () => void;
  duplicate: any;
  onDismissDuplicate: () => void;
  onShowAccountDuplicate: (account: Account) => void;
  error: string;
  onDismissError: () => void;
  notice: string;
  onDismissNotice: () => void;
  onRefresh: () => void;
  onActivate: (id: string) => void;
  onSignOut: () => void;
  onAddAccount: () => Promise<void>;
  onDeleteAccount: (id: string) => Promise<void>;
  appVersion: string;
  updateStatus: { state: string; version?: string; percent?: number; message?: string };
  onCheckUpdate: () => void;
  onInstallUpdate: () => void;
}) {
  const {
    user, accounts, active, activeAccount, leads, allLeads, allLeadsCount, openChat, openChatPeerInfo, selectedLead, setSelectedLead,
    updateLead, templates, onAddTemplate, query, setQuery, muted, onToggleMute,
    duplicate, onDismissDuplicate, onShowAccountDuplicate, error, onDismissError, notice, onDismissNotice, onRefresh, onActivate, onSignOut,
    onAddAccount,
    onDeleteAccount,
    appVersion,
    updateStatus,
    onCheckUpdate,
    onInstallUpdate,
  } = props;

  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [menuAccountId, setMenuAccountId] = useState<{ id: string; top: number; left: number } | null>(null);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>("leads");
  const [stageFilter, setStageFilter] = useState<string>("ALL");
  const [groups, setGroups] = useState<string[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("okscrm_groups") || "[]");
      return Array.isArray(saved) && saved.length ? saved : ["Default Group"];
    } catch {
      return ["Default Group"];
    }
  });
  const [accountGroupMap, setAccountGroupMap] = useState<Record<string, string>>(() => {
    try {
      return JSON.parse(localStorage.getItem("okscrm_account_groups") || "{}") || {};
    } catch {
      return {};
    }
  });
  const [activeGroup, setActiveGroup] = useState<string>("Default Group");
  const [addingGroup, setAddingGroup] = useState(false);
  const [groupDraft, setGroupDraft] = useState("");
  const [addingTemplate, setAddingTemplate] = useState(false);
  const [templateDraft, setTemplateDraft] = useState({ title: "", content: "" });
  const [sunOn, setSunOn] = useState<Record<string, boolean>>({});
  const [unreadByAccount, setUnreadByAccount] = useState<Record<string, number>>({});
  const [savedPing, setSavedPing] = useState(false);
  const [translationEnabled, setTranslationEnabled] = useState<boolean>(() => localStorage.getItem("okscrm_translate_auto") !== "0");
  const [translationLang, setTranslationLang] = useState<string>(() => localStorage.getItem("okscrm_translate_lang") || "en");
  const [outgoingTranslateEnabled, setOutgoingTranslateEnabled] = useState<boolean>(() => localStorage.getItem("okscrm_translate_outgoing") === "1");
  const [outgoingTranslateLang, setOutgoingTranslateLang] = useState<string>(() => localStorage.getItem("okscrm_translate_outgoing_lang") || "en");

  const slotRef = useRef<HTMLDivElement | null>(null);
  const [isMaximized, setIsMaximized] = useState(false);

  useEffect(() => {
    window.okscrm.windowIsMaximized?.().then((v: boolean) => setIsMaximized(!!v)).catch(() => {});
    const off = window.okscrm.on("window:state", (p: any) => setIsMaximized(!!p?.maximized));
    return () => { off?.(); };
  }, []);

  useEffect(() => {
    const off = window.okscrm.on("tg:session-state", (payload: any) => {
      if (!payload?.accountId) return;
      setSunOn((prev) => ({ ...prev, [payload.accountId]: !!payload.enabled }));
      if (!payload.enabled) {
        setUnreadByAccount((prev) => {
          if (!(payload.accountId in prev)) return prev;
          const next = { ...prev };
          delete next[payload.accountId];
          return next;
        });
      }
    });
    return off;
  }, []);

  // Per-session unread label. The main process tracks each Telegram account's
  // unread count from its web client title, so sessions that are not currently
  // open still get a badge when a new message arrives.
  useEffect(() => {
    let alive = true;
    window.okscrm.getUnreadCounts?.().then((counts) => {
      if (!alive || !counts || typeof counts !== "object") return;
      const next: Record<string, number> = {};
      for (const [id, value] of Object.entries(counts)) {
        const count = Math.max(0, Math.floor(Number(value) || 0));
        if (count > 0) next[String(id)] = count;
      }
      setUnreadByAccount(next);
    }).catch(() => {});
    const off = window.okscrm.on("tg:account-unread", (payload: any) => {
      if (!payload?.accountId) return;
      const accountId = String(payload.accountId);
      const count = Math.max(0, Math.floor(Number(payload.count) || 0));
      setUnreadByAccount((prev) => {
        if (count <= 0) {
          if (!(accountId in prev)) return prev;
          const next = { ...prev };
          delete next[accountId];
          return next;
        }
        if (prev[accountId] === count) return prev;
        return { ...prev, [accountId]: count };
      });
    });
    return () => { alive = false; off?.(); };
  }, []);

  useEffect(() => {
    const close = () => setMenuAccountId(null);
    document.addEventListener("click", close);
    return () => document.removeEventListener("click", close);
  }, []);

  useEffect(() => {
    localStorage.setItem("okscrm_groups", JSON.stringify(groups));
  }, [groups]);

  useEffect(() => {
    localStorage.setItem("okscrm_translate_auto", translationEnabled ? "1" : "0");
    localStorage.setItem("okscrm_translate_lang", translationLang);
    localStorage.setItem("okscrm_translate_outgoing", outgoingTranslateEnabled ? "1" : "0");
    localStorage.setItem("okscrm_translate_outgoing_lang", outgoingTranslateLang);
    window.okscrm.setTranslationSettings({ enabled: translationEnabled, targetLang: translationLang, outgoingEnabled: outgoingTranslateEnabled, outgoingLang: outgoingTranslateLang }).catch(() => {});
  }, [translationEnabled, translationLang, outgoingTranslateEnabled, outgoingTranslateLang]);

  useEffect(() => {
    localStorage.setItem("okscrm_account_groups", JSON.stringify(accountGroupMap));
  }, [accountGroupMap]);

  useEffect(() => {
    const el = slotRef.current;
    if (!el) return;

    let raf = 0;
    const syncBounds = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        if (!slotRef.current) return;
        if (!accounts.length) {
          window.okscrm.setViewBounds({ x: 0, y: 0, width: 0, height: 0 }).catch(() => {});
          return;
        }
        const rect = slotRef.current.getBoundingClientRect();
        window.okscrm.setViewBounds({
          x: Math.round(rect.left),
          y: Math.round(rect.top),
          width: Math.max(0, Math.round(rect.width)),
          height: Math.max(0, Math.round(rect.height)),
        }).catch(() => {});
      });
    };

    syncBounds();
    const observer = new ResizeObserver(syncBounds);
    observer.observe(el);
    window.addEventListener("resize", syncBounds);

    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
      window.removeEventListener("resize", syncBounds);
    };
  }, [accounts.length, sidebarCollapsed, drawerOpen, drawerTab, duplicate]);

  useEffect(() => {
    if (!selectedLead) return;
    // Keep the live Chat Info tab open when a new conversation is detected.
    setDrawerTab((tab) => (tab === "chat" ? tab : "profile"));
  }, [selectedLead?._id]);

  const groupAccounts = useMemo(() => {
    if (activeGroup === "Default Group") return accounts;
    return accounts.filter((a) => (accountGroupMap[a._id] || "Default Group") === activeGroup);
  }, [accounts, activeGroup, accountGroupMap]);

  const stageFilteredLeads = useMemo(() => {
    if (stageFilter === "ALL") return leads;
    return leads.filter((l) => l.leadStage === stageFilter);
  }, [leads, stageFilter]);

  // Every stable identity field is indexed across all leads (not just the
  // filtered list) so duplicate hearts stay correct while searching.
  const duplicateGroups = useMemo(() => {
    const index = new Map<string, Map<string, Lead>>();
    const add = (key: string, lead: Lead) => {
      const leadsById = index.get(key) ?? new Map<string, Lead>();
      leadsById.set(lead._id, lead);
      index.set(key, leadsById);
    };
    for (const l of allLeads) {
      if (l.telegramUserId) add(`tg:${l.telegramUserId}`, l);
      const username = (l.telegramUsername || "").trim().replace(/^@/, "").toLowerCase();
      if (username) add(`username:${username}`, l);
      const phone = (l.phoneNumber || "").replace(/\D/g, "");
      if (phone.length >= 7) add(`phone:${phone}`, l);
    }
    const groups = new Map<string, Lead[]>();
    for (const leadsById of index.values()) {
      if (leadsById.size < 2) continue;
      const group = Array.from(leadsById.values());
      for (const lead of group) groups.set(lead._id, group.filter((other) => other._id !== lead._id));
    }
    return groups;
  }, [allLeads]);

  const duplicateLeadIds = useMemo(() => new Set(duplicateGroups.keys()), [duplicateGroups]);

  // The lead record that matches the conversation currently open in Telegram.
  const openChatLead = useMemo(() => {
    if (!openChat) return null;
    const direct = allLeads.find((l) => l.telegramUserId && l.telegramUserId === openChat.peerId);
    if (direct) return direct;
    const username = (openChat.telegramUsername || "").trim().replace(/^@/, "").toLowerCase();
    if (username) {
      const byUsername = allLeads.find((l) => (l.telegramUsername || "").trim().replace(/^@/, "").toLowerCase() === username);
      if (byUsername) return byUsername;
    }
    const phone = (openChat.phoneNumber || "").replace(/\D/g, "");
    if (phone.length >= 7) {
      const byPhone = allLeads.find((l) => (l.phoneNumber || "").replace(/\D/g, "") === phone);
      if (byPhone) return byPhone;
    }
    return null;
  }, [allLeads, openChat]);

  // For chats claimed by another agent the lead is intentionally not in this
  // agent's list, but check-or-claim still reports who owns it.
  const openChatNotice = useMemo(() => {
    if (!openChat || !duplicate || duplicate.kind !== "OTHER_AGENT") return null;
    const ownerPeers = [duplicate?.lead?.telegramUserId, duplicate?.telegramUserId]
      .filter((id: unknown) => !!id)
      .map((id: unknown) => String(id));
    if (!ownerPeers.length || !ownerPeers.includes(String(openChat.peerId))) return null;
    return duplicate;
  }, [duplicate, openChat]);

  const openChatFallbackName = openChat?.clientName && openChat.clientName !== "Telegram contact" ? openChat.clientName : "";
  const openChatName = openChatLead?.clientName || openChatPeerInfo?.clientName || openChatFallbackName || "Telegram contact";
  const openChatUsername = (openChatLead?.telegramUsername || openChatPeerInfo?.clientUsername || openChat?.telegramUsername || "").replace(/^@/, "");
  const openChatPhone = openChatLead?.phoneNumber || openChat?.phoneNumber || "";

  function handleCreateGroup(e: React.FormEvent) {
    e.preventDefault();
    const name = groupDraft.trim();
    if (!name) return;
    if (!groups.includes(name)) setGroups((prev) => [...prev, name]);
    setActiveGroup(name);
    setGroupDraft("");
    setAddingGroup(false);
  }

  function nextGroupName(accountId: string) {
    if (groups.length <= 1) return "Default Group";
    const current = accountGroupMap[accountId] || "Default Group";
    const nextIdx = (groups.indexOf(current) + 1) % groups.length;
    return groups[nextIdx];
  }

  function assignAccountGroup(accountId: string) {
    if (groups.length <= 1) return;
    const next = nextGroupName(accountId);
    setAccountGroupMap((prev) => ({ ...prev, [accountId]: next }));
  }

  async function handleSaveTemplate(e: React.FormEvent) {
    e.preventDefault();
    if (!templateDraft.title.trim() || !templateDraft.content.trim()) return;
    await onAddTemplate(templateDraft.title.trim(), templateDraft.content.trim());
    setTemplateDraft({ title: "", content: "" });
    setAddingTemplate(false);
  }

  function openTab(tab: DrawerTab) {
    if (drawerOpen && drawerTab === tab) {
      setDrawerOpen(false);
    } else {
      setDrawerTab(tab);
      setDrawerOpen(true);
    }
  }

  function triggerSavedFeedback() {
    setSavedPing(true);
    setTimeout(() => setSavedPing(false), 1400);
  }

  return (
    <div className="agent-shell">
      <header className="agent-topbar window-drag">
        <div className="agent-topbar-left">
          <span className="agent-brand-badge">OKSCRM</span>
          <span className="agent-user-meta">User: <b>{user.name}</b></span>
          {active && <span className="agent-session-tag">{accountDisplayName(active)}{active.phoneNumber ? ` · ${active.phoneNumber}` : ""}</span>}
        </div>
        <div className="agent-topbar-right">
          <UpdateActionButton appVersion={appVersion} updateStatus={updateStatus} onCheck={onCheckUpdate} onInstall={onInstallUpdate} compact />
          <span className="agent-vip-pill"><i className="agent-live-dot" /> Online · {allLeadsCount} Leads</span>
          <span className="agent-sync-pill"><Wifi size={13} /> CRM Connected</span>
          <button className="agent-top-icon no-drag" title="Refresh workspace" onClick={onRefresh}><RefreshCw size={14} /></button>
          <button className="agent-top-icon no-drag" title={muted ? "Unmute notifications" : "Mute notifications"} onClick={onToggleMute}>
            {muted ? <BellOff size={14} /> : <Bell size={14} />}
          </button>
          <div className="window-controls no-drag" aria-label="Window controls">
            <button className="win-btn" title="Minimize" onClick={() => window.okscrm.windowMinimize?.()}>–</button>
            <button className="win-btn" title={isMaximized ? "Restore" : "Maximize"} onClick={() => window.okscrm.windowMaximize?.()}>{isMaximized ? "❐" : "□"}</button>
            <button className="win-btn win-close" title="Close" onClick={() => window.okscrm.windowClose?.()}>✕</button>
          </div>
        </div>
      </header>

            <div className="agent-body">
        {/* Far-Left App Icon Rail */}
        <nav className="agent-platform-rail" aria-label="Workspace navigation">
          <div className="platform-brand" title="OKSCRM">
            <Building2 size={18} />
          </div>
          <button
            className={`platform-rail-btn ${!drawerOpen ? "active" : ""}`}
            title="Telegram Workspace (Side-by-Side)"
            onClick={() => setDrawerOpen(false)}
          >
            <MessageSquareText size={19} />
          </button>
          <button
            className={`platform-rail-btn ${drawerOpen && drawerTab === "leads" ? "active" : ""}`}
            title="Leads"
            onClick={() => openTab("leads")}
          >
            <Users size={18} />
          </button>
          <button
            className={`platform-rail-btn ${drawerOpen && drawerTab === "profile" ? "active" : ""}`}
            title="Lead Profile"
            onClick={() => openTab("profile")}
          >
            <UserCheck size={18} />
          </button>
          <button
            className={`platform-rail-btn ${drawerOpen && drawerTab === "templates" ? "active" : ""}`}
            title="Quick Replies"
            onClick={() => openTab("templates")}
          >
            <FileText size={18} />
          </button>
          <button
            className={`platform-rail-btn ${drawerOpen && drawerTab === "session" ? "active" : ""}`}
            title="Session Info"
            onClick={() => openTab("session")}
          >
            <Globe size={18} />
          </button>
          <div className="tool-rail-spacer" />
          <button
            className="platform-rail-btn"
            title={muted ? "Unmute notifications" : "Mute notifications"}
            onClick={onToggleMute}
          >
            {muted ? <BellOff size={17} /> : <Bell size={17} />}
          </button>
          <button className="platform-rail-btn" title="Sign out" onClick={onSignOut}>
            <LogOut size={17} />
          </button>
        </nav>

        {/* Left Account & Group Sidebar */}
        <aside className={`agent-sidebar ${sidebarCollapsed ? "collapsed" : ""}`}>
          <div className="agent-sidebar-head">
            {!sidebarCollapsed && <span className="agent-tg-title">Telegram</span>}
            <button className="agent-icon-btn" title={sidebarCollapsed ? "Expand accounts" : "Collapse accounts"} onClick={() => setSidebarCollapsed((v) => !v)}>
              <Menu size={17} />
            </button>
          </div>

          {!sidebarCollapsed && (
            <>
              <div className="agent-group-actions">
                <button className="agent-green-btn" onClick={() => setAddingGroup((v) => !v)}>
                  <Plus size={15} /> Add new group
                </button>
              </div>

              {addingGroup && (
                <form className="agent-group-form" onSubmit={handleCreateGroup}>
                  <input
                    value={groupDraft}
                    onChange={(e) => setGroupDraft(e.target.value)}
                    placeholder="Group name…"
                    autoFocus
                  />
                  <button type="submit" className="agent-mini-save">Add</button>
                </form>
              )}

              {groups.length > 1 && (
                <div className="agent-group-pills">
                  {groups.map((g) => (
                    <button key={g} className={activeGroup === g ? "active" : ""} onClick={() => setActiveGroup(g)}>
                      {g}
                    </button>
                  ))}
                </div>
              )}

              <div className="agent-group-header">
                <span>{activeGroup} ({groupAccounts.length})</span>
                <button onClick={() => onAddAccount()}>+ Add</button>
              </div>
            </>
          )}

          <div className="agent-account-list">
            {groupAccounts.map((acc) => {
              const isSelected = activeAccount === acc._id;
              const sessionOn = sunOn[acc._id] !== false;
              const loggedIn = isAccountLoggedIn(acc);
              const effectiveOnline = sessionOn && acc.status === "ONLINE";
              const displayName = accountDisplayName(acc);
              const unreadCount = unreadByAccount[acc._id] ?? 0;
              const unreadLabel = unreadCount > 99 ? "99+" : String(unreadCount);
              const subline = loggedIn
                ? (acc.telegramUsername ? `@${acc.telegramUsername}` : (acc.phoneNumber || "Connected"))
                : "Not connected";
              return (
                <div
                  key={acc._id}
                  role="button"
                  tabIndex={0}
                  className={`agent-account-card ${isSelected ? "active" : ""} ${sidebarCollapsed ? "compact" : ""}`}
                  onClick={() => onActivate(acc._id)}
                  onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") onActivate(acc._id); }}
                  title={displayName}
                >
                  <div className="agent-acc-avatar" style={{ background: loggedIn && acc.profilePhoto ? "transparent" : (loggedIn ? pickColor(displayName) : "#3f3f46") }}>
                    {loggedIn && acc.profilePhoto
                      ? <img src={acc.profilePhoto} alt={displayName} className="agent-acc-photo" />
                      : <span>{loggedIn ? initials(displayName) : "NS"}</span>}
                    <i className={`agent-acc-status ${effectiveOnline ? "online" : "offline"}`} />
                    {sidebarCollapsed && unreadCount > 0 && (
                      <span
                        className="agent-acc-unread-dot"
                        title={`${unreadCount} unread message${unreadCount === 1 ? "" : "s"}`}
                        aria-label={`${unreadCount} unread messages`}
                      />
                    )}
                  </div>
                  {!sidebarCollapsed && (
                    <>
                      <div className="agent-acc-info">
                        <div className="agent-acc-name-row">
                          <b>{displayName}</b>
                          {unreadCount > 0 && (
                            <span
                              className="agent-acc-unread"
                              title={`${unreadCount} unread message${unreadCount === 1 ? "" : "s"}`}
                              aria-label={`${unreadCount} unread messages`}
                            >{unreadLabel}</span>
                          )}
                        </div>
                        <small>{subline}</small>
                        {acc.duplicateOf && (
                          <span
                            className="agent-acc-dup"
                            role="button"
                            tabIndex={0}
                            style={{ cursor: "pointer" }}
                            title={`Same Telegram login as ${acc.duplicateOf.label}${acc.duplicateOf.telegramUsername ? ` (@${acc.duplicateOf.telegramUsername.replace(/^@/, "")})` : ""}. Click for details.`}
                            onClick={(e) => { e.stopPropagation(); onShowAccountDuplicate(acc); }}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                e.stopPropagation();
                                onShowAccountDuplicate(acc);
                              }
                            }}
                          >DUP LOGIN</span>
                        )}
                        {loggedIn && <span className={`agent-acc-owner ${effectiveOnline ? "online" : "offline"}`}>{effectiveOnline ? "Online" : "Offline"}</span>}
                      </div>
                      <div className="agent-acc-actions">
                        <button
                          type="button"
                          className={`agent-sun-btn ${sunOn[acc._id] !== false ? "on" : ""}`}
                          title={sunOn[acc._id] !== false ? "Turn off session" : "Turn on session"}
                          onClick={(e) => {
                            e.stopPropagation();
                            const nextOn = sunOn[acc._id] === false;
                            setSunOn((prev) => ({ ...prev, [acc._id]: nextOn }));
                            if (nextOn) window.okscrm.startAccount(acc._id).catch(() => {});
                            else window.okscrm.shutdownAccount(acc._id).catch(() => {});
                          }}
                        >
                          <Sun size={12} />
                        </button>
                        <button
                          type="button"
                          title="Reload Telegram session"
                          onClick={(e) => { e.stopPropagation(); window.okscrm.reloadAccount(acc._id); }}
                        >
                          <RefreshCw size={12} />
                        </button>
                        <div className="agent-acc-menu-wrap">
                          <button
                            type="button"
                            title="Session options"
                            onClick={(e) => {
                              e.stopPropagation();
                              const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
                              setMenuAccountId((prev) => prev?.id === acc._id ? null : { id: acc._id, top: rect.bottom + 4, left: Math.max(8, rect.right - 170) });
                            }}
                          >
                            <MoreVertical size={13} />
                          </button>
                          {menuAccountId?.id === acc._id && (
                            <div className="agent-acc-menu" style={{ top: menuAccountId.top, left: menuAccountId.left }} onClick={(e) => e.stopPropagation()}>
                              {groups.length > 1 && (
                                <button type="button" onClick={() => { setMenuAccountId(null); assignAccountGroup(acc._id); }}>
                                  <Menu size={13} /> Next group: {nextGroupName(acc._id)}
                                </button>
                              )}
                              <button type="button" onClick={() => { setMenuAccountId(null); window.okscrm.reloadAccount(acc._id); }}>
                                <RefreshCw size={13} /> Refresh session
                              </button>
                              <button type="button" className="danger" onClick={async () => { setMenuAccountId(null); await onDeleteAccount(acc._id); }}>
                                Delete session
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    </>
                  )}
                </div>
              );
            })}

            {!groupAccounts.length && !sidebarCollapsed && (
              <div className="agent-sidebar-empty">
                <MessageSquareText size={22} />
                <p>{accounts.length ? "No accounts in this group." : "No Telegram sessions yet. Add one to start."}</p>
                {!accounts.length && <button className="agent-green-btn" onClick={() => onAddAccount()}><Plus size={14} /> New session</button>}
              </div>
            )}
          </div>

          {!sidebarCollapsed && (
            <div className="agent-sidebar-foot">
              <button
                className="agent-session-top-btn"
                onClick={() => activeAccount && onActivate(activeAccount)}
                disabled={!activeAccount}
              >
                <ArrowUpToLine size={14} /> Session to Top
              </button>
            </div>
          )}
        </aside>

        {/* Center Telegram WebContentsView Slot */}
        <div className="agent-stage">
          <section className="agent-telegram-slot" ref={slotRef}>
            {!accounts.length ? (
            <div className="agent-empty-center">
              <div className="agent-empty-card">
                <MessageSquareText size={34} />
                <h3>No Telegram account assigned</h3>
                <p>Ask your owner to assign a Telegram account profile to you. Once assigned, open it from the left panel and sign in to Telegram Web.</p>
              </div>
            </div>
          ) : activeAccount && sunOn[activeAccount] === false ? (
            <div className="agent-empty-center agent-session-closed">
              <div className="agent-empty-card">
                <MessageSquareText size={30} />
                <h3>Session closed</h3>
                <p>This Telegram session is turned off. Turn it back on from the session card.</p>
              </div>
            </div>
          ) : (
            <div className="agent-empty-center">
              <div className="agent-empty-card">
                <MessageSquareText size={30} />
                <h3>{accountDisplayName(active)}</h3>
                <p>Live Telegram session renders directly in this workspace pane.</p>
                <div className="agent-center-btns">
                  <button className="agent-tg-blue-btn" onClick={() => activeAccount && onActivate(activeAccount)}>Focus active account</button>
                  {activeAccount && <button className="agent-light-btn" onClick={() => window.okscrm.reloadAccount(activeAccount)}><RefreshCw size={14} /> Reload session</button>}
                </div>
              </div>
            </div>
          )}
          </section>
        </div>

        {/* Right Collapsible CRM Drawer */}
        {drawerOpen && (
          <aside className="agent-crm-drawer">
            {drawerTab === "leads" && (
              <div className="drawer-view">
                <div className="drawer-search-head">
                  <div className="drawer-search-pill">
                    <Search size={15} />
                    <input placeholder="Search" value={query} onChange={(e) => setQuery(e.target.value)} />
                    {query && <button onClick={() => setQuery("")}><X size={13} /></button>}
                  </div>
                </div>
                <div className="drawer-tabs-strip">
                  {["ALL", ...stages].map((st) => (
                    <button key={st} className={stageFilter === st ? "active" : ""} onClick={() => setStageFilter(st)}>
                      {st === "ALL" ? `All (${leads.length})` : st}
                    </button>
                  ))}
                </div>
                <div className="drawer-list-scroll">
                  {stageFilteredLeads.map((lead) => {
                    const isActive = selectedLead?._id === lead._id;
                    return (
                      <button
                        key={lead._id}
                        className={`tg-lead-row ${isActive ? "active" : ""}`}
                        onClick={() => { setSelectedLead(lead); setDrawerTab("profile"); }}
                      >
                        <div className="tg-lead-avatar" style={{ background: pickColor(lead.clientName) }}>
                          {initials(lead.clientName)}
                        </div>
                        <div className="tg-lead-main">
                          <div className="tg-lead-top">
                            <b className={duplicateLeadIds.has(lead._id) ? "dup-name" : ""}>
                              {lead.clientName}
                              {duplicateLeadIds.has(lead._id) && (
                                <DuplicateHeart lead={lead} others={duplicateGroups.get(lead._id) ?? []} accounts={accounts} />
                              )}
                            </b>
                            <span>{new Date(lead.updatedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
                          </div>
                          <div className="tg-lead-sub">
                            <small>{lead.preferredLocation || (lead.telegramUsername ? `@${lead.telegramUsername}` : lead.phoneNumber) || "Telegram lead"}</small>
                            <em className={`tg-stage-chip ${stageTone[lead.leadStage] || ""}`}>{lead.leadStage}</em>
                          </div>
                        </div>
                      </button>
                    );
                  })}
                  {!stageFilteredLeads.length && (
                    <div className="drawer-empty">
                      <Users size={26} />
                      <p>No leads match this filter yet. Open a Telegram chat to auto-claim a lead.</p>
                    </div>
                  )}
                </div>
              </div>
            )}

            {drawerTab === "chat" && (
              <div className="drawer-view chat-info-view">
                <div className="drawer-header">
                  <b>Chat Info</b>
                  {openChat && <span className="chat-live-pill"><i /> Live</span>}
                </div>
                {openChat ? (
                  <div className="profile-scroll">
                    <div className="profile-hero-card chat-hero">
                      <div className="profile-avatar-lg" style={{ background: pickColor(openChatName) }}>
                        {initials(openChatName)}
                      </div>
                      <h3>{openChatName}</h3>
                      <p>
                        {openChatUsername
                          ? `@${openChatUsername}`
                          : openChatPhone || `ID ${openChat.peerId}`}
                      </p>
                      {openChatLead && <span className={`stage-pill ${stageTone[openChatLead.leadStage] || ""}`}>{openChatLead.leadStage}</span>}
                    </div>

                    {openChatPeerInfo && !openChatLead && openChatPeerInfo.kind !== "NONE" && (
                      <div className={`chat-dup-warning ${openChatPeerInfo.kind === "SAME_AGENT_OTHER_ACCOUNT" ? "same" : ""}`}>
                        <Shield size={16} />
                        <div>
                          <b>{openChatPeerInfo.kind === "SAME_AGENT_OTHER_ACCOUNT" ? "Already contacted from your other account" : "Claimed by another agent"}</b>
                          <span>Agent: <strong>{openChatPeerInfo.agentName || (openChatPeerInfo.kind === "SAME_AGENT_OTHER_ACCOUNT" ? user.name : "Another agent")}</strong></span>
                          <span>Account: <strong>{duplicatePeerAccountText(openChatPeerInfo)}</strong></span>
                        </div>
                      </div>
                    )}

                    <div className="profile-group-card">
                      <div className="chat-info-title">Telegram chat</div>
                      <div className="session-kv"><span>Telegram ID</span><b>{openChat.peerId}</b></div>
                      <div className="session-kv"><span>Username</span><b>{openChatUsername ? `@${openChatUsername}` : "Not shared"}</b></div>
                      <div className="session-kv"><span>Phone number</span><b>{openChatPhone || "Not shared"}</b></div>
                      <div className="session-kv"><span>Opened in</span><b>{active ? `${active.label} · ${accountDisplayName(active)}` : "No account"}</b></div>
                    </div>

                    <div className="profile-group-card">
                      <div className="chat-info-title">CRM record</div>
                      {openChatLead ? (
                        <>
                          <div className="session-kv"><span>Claimed by</span><b>{openChatLead.claimedByAgentName || "Unknown agent"}</b></div>
                          <div className="session-kv"><span>Account</span><b>{leadAccountSummary(openChatLead, accounts)}</b></div>
                          <div className="session-kv"><span>Stage</span><b>{openChatLead.leadStage}</b></div>
                          <div className="session-kv"><span>Location</span><b>{openChatLead.preferredLocation || "—"}</b></div>
                          <div className="session-kv"><span>Chosen ID</span><b>{openChatLead.chosenId || "—"}</b></div>
                          <div className="session-kv"><span>Last update</span><b>{new Date(openChatLead.updatedAt).toLocaleString()}</b></div>
                        </>
                      ) : openChatPeerInfo ? (
                        <>
                          <div className="session-kv"><span>Status</span><b>{openChatPeerInfo.kind === "SAME_AGENT_OTHER_ACCOUNT" ? "In your other account" : "TAKEN by another agent"}</b></div>
                          <div className="session-kv"><span>Claimed by</span><b>{openChatPeerInfo.agentName || (openChatPeerInfo.kind === "SAME_AGENT_OTHER_ACCOUNT" ? user.name : "Another agent")}</b></div>
                          <div className="session-kv"><span>Account</span><b>{duplicatePeerAccountText(openChatPeerInfo)}</b></div>
                        </>
                      ) : openChatNotice ? (
                        <>
                          <div className="session-kv"><span>Claimed by</span><b>{openChatNotice.originalAgentName || openChatNotice.lead?.claimedByAgentName || "Another agent"}</b></div>
                          <div className="session-kv">
                            <span>Account</span>
                            <b>
                              {(openChatNotice.originalAccounts ?? []).length
                                ? openChatNotice.originalAccounts.map((a: any) => describeAccount(a)).join(" / ")
                                : "Unknown account"}
                            </b>
                          </div>
                          <div className="session-kv"><span>Stage</span><b>{openChatNotice.lead?.leadStage || "—"}</b></div>
                        </>
                      ) : (
                        <p className="tg-hint">No CRM lead is linked to this chat yet. It will appear after the first message or when the chat is claimed.</p>
                      )}
                    </div>

                    {openChatLead && duplicateLeadIds.has(openChatLead._id) && (
                      <div className="chat-dup-warning">
                        <Shield size={16} />
                        <div>
                          <b>Duplicate client</b>
                          This client also exists in {(duplicateGroups.get(openChatLead._id) ?? []).length} other lead record(s)
                          {(duplicateGroups.get(openChatLead._id) ?? []).some((l) => l.claimedByAgentName)
                            ? ` — claimed by ${Array.from(new Set((duplicateGroups.get(openChatLead._id) ?? []).map((l) => l.claimedByAgentName).filter(Boolean))).join(", ")}`
                            : ""}.
                        </div>
                      </div>
                    )}

                    {openChatLead?.notes && (
                      <div className="profile-group-card">
                        <div className="chat-info-title">Notes</div>
                        <p className="chat-info-notes">{openChatLead.notes}</p>
                      </div>
                    )}

                    {openChatLead && (
                      <button
                        className="agent-tg-blue-btn"
                        style={{ width: "100%" }}
                        onClick={() => { setSelectedLead(openChatLead); setDrawerTab("profile"); }}
                      >
                        Open full lead profile
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="drawer-empty">
                    <MessageSquareText size={28} />
                    <b>No chat open</b>
                    <p>Open a conversation in Telegram and its details will appear here.</p>
                  </div>
                )}
              </div>
            )}

            {drawerTab === "profile" && (
              <div className="drawer-view profile-view">
                <div className="drawer-header">
                  <button className="drawer-back-btn" onClick={() => setDrawerTab("leads")} title="Back to leads">
                    <ArrowLeft size={17} />
                  </button>
                  <b>Lead Details</b>
                  {selectedLead && <span className={`stage-pill ${stageTone[selectedLead.leadStage] || ""}`}>{selectedLead.leadStage}</span>}
                </div>

                {selectedLead ? (
                  <div className="profile-scroll">
                    <div className="profile-hero-card">
                      <div className="profile-avatar-lg" style={{ background: pickColor(selectedLead.clientName) }}>
                        {initials(selectedLead.clientName)}
                      </div>
                      <h3 className={duplicateLeadIds.has(selectedLead._id) ? "dup-name" : ""}>
                        {selectedLead.clientName}
                        {duplicateLeadIds.has(selectedLead._id) && (
                          <DuplicateHeart lead={selectedLead} others={duplicateGroups.get(selectedLead._id) ?? []} accounts={accounts} />
                        )}
                      </h3>
                      <p>{selectedLead.telegramUsername ? `@${selectedLead.telegramUsername}` : selectedLead.phoneNumber || "Telegram contact"}</p>
                    </div>

                    <div className="profile-group-card">
                      <label className="tg-field">
                        <span>Lead stage</span>
                        <select
                          value={selectedLead.leadStage}
                          onChange={(e) => { updateLead("leadStage", e.target.value); triggerSavedFeedback(); }}
                        >
                          {stages.map((s) => <option key={s}>{s}</option>)}
                        </select>
                      </label>
                      <label className="tg-field">
                        <span>Location</span>
                        <input
                          value={selectedLead.preferredLocation ?? ""}
                          onChange={(e) => setSelectedLead({ ...selectedLead, preferredLocation: e.target.value })}
                          onBlur={(e) => { updateLead("preferredLocation", e.target.value); triggerSavedFeedback(); }}
                          placeholder="Enter location"
                        />
                      </label>
                      <label className="tg-field">
                        <span>Chosen ID</span>
                        <input
                          value={selectedLead.chosenId ?? ""}
                          onChange={(e) => setSelectedLead({ ...selectedLead, chosenId: e.target.value })}
                          onBlur={(e) => { updateLead("chosenId", e.target.value); triggerSavedFeedback(); }}
                          placeholder="Enter chosen ID"
                        />
                      </label>
                      <label className="tg-field">
                        <span>Notes</span>
                        <textarea
                          value={selectedLead.notes ?? ""}
                          onChange={(e) => setSelectedLead({ ...selectedLead, notes: e.target.value })}
                          onBlur={(e) => { updateLead("notes", e.target.value); triggerSavedFeedback(); }}
                          placeholder="Add context for your next conversation…"
                        />
                      </label>
                    </div>

                    <div className="profile-group-card">
                      <div className="profile-meta-row">
                        <div className="meta-icon-green"><Phone size={15} /></div>
                        <div>
                          <b>Claimed by {selectedLead.claimedByAgentName}</b>
                          <small>{selectedLead.phoneNumber || "Phone protected inside organization CRM"}</small>
                        </div>
                      </div>
                    </div>

                    <div className="profile-group-card">
                      <button
                        className="profile-archive-row"
                        onClick={() => { updateLead("isArchived", !selectedLead.isArchived); triggerSavedFeedback(); }}
                      >
                        <span className={`tg-checkbox ${selectedLead.isArchived ? "checked" : ""}`}>
                          {selectedLead.isArchived && <Check size={12} />}
                        </span>
                        <span>{selectedLead.isArchived ? "Archived (click to restore)" : "Archive / release lead"}</span>
                      </button>
                    </div>

                    <button
                      className="profile-fab-save"
                      title="Save lead details"
                      onClick={() => {
                        updateLead("notes", selectedLead.notes ?? "");
                        triggerSavedFeedback();
                      }}
                    >
                      <Check size={18} />
                    </button>
                    {savedPing && <div className="profile-saved-badge">Saved</div>}
                  </div>
                ) : (
                  <div className="drawer-empty">
                    <UserCheck size={28} />
                    <b>No lead selected</b>
                    <p>Pick a lead from the Leads tab or open a Telegram chat to claim one.</p>
                  </div>
                )}
              </div>
            )}

            {drawerTab === "templates" && (
              <div className="drawer-view">
                <div className="drawer-header">
                  <b>Quick Replies</b>
                  <button className="drawer-add-pill" onClick={() => setAddingTemplate((v) => !v)}>
                    <Plus size={13} /> New
                  </button>
                </div>
                <div className="profile-scroll">
                  {addingTemplate && (
                    <form className="profile-group-card template-form" onSubmit={handleSaveTemplate}>
                      <label className="tg-field">
                        <span>Title</span>
                        <input value={templateDraft.title} onChange={(e) => setTemplateDraft({ ...templateDraft, title: e.target.value })} placeholder="e.g. Viewing follow-up" required />
                      </label>
                      <label className="tg-field">
                        <span>Message text</span>
                        <textarea value={templateDraft.content} onChange={(e) => setTemplateDraft({ ...templateDraft, content: e.target.value })} placeholder="Text inserted into Telegram…" required />
                      </label>
                      <button type="submit" className="agent-tg-blue-btn">Save template</button>
                    </form>
                  )}
                  <div className="profile-group-card template-list-card">
                    {templates.map((t) => (
                      <button key={t._id} className="tg-template-item" onClick={() => window.okscrm.insertText(t.content)}>
                        <div>
                          <b>{t.title}</b>
                          <small>{t.content}</small>
                        </div>
                        <Send size={14} />
                      </button>
                    ))}
                    {!templates.length && (
                      <div className="drawer-empty compact">
                        <FileText size={24} />
                        <p>No quick replies yet. Create one to insert canned messages with one click.</p>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            )}

            {drawerTab === "session" && (
              <div className="drawer-view">
                <div className="drawer-header">
                  <b>Session & Account</b>
                </div>
                <div className="profile-scroll">
                  <div className="profile-group-card session-info-card">
                    <div className="session-kv"><span>Active session</span><b>{active ? accountDisplayName(active) : "None"}</b></div>
                    <div className="session-kv"><span>Phone number</span><b>{active?.phoneNumber || "Not detected yet"}</b></div>
                    <div className="session-kv"><span>Status</span><b className="text-green">{active?.status || "ONLINE"}</b></div>
                    <div className="session-kv"><span>Agent</span><b>{user.name}</b></div>
                    <div className="session-actions-stack">
                      <button className="agent-tg-blue-btn" disabled={!activeAccount} onClick={() => activeAccount && onActivate(activeAccount)}>Focus Telegram View</button>
                      <button className="agent-light-btn" disabled={!activeAccount} onClick={() => activeAccount && window.okscrm.reloadAccount(activeAccount)}><RefreshCw size={14} /> Reload Telegram Session</button>
                    </div>
                  </div>

                  <div className="profile-group-card session-info-card">
                    <div className="drawer-header" style={{ padding: 0, marginBottom: 12, border: 0 }}>
                      <b>Translation</b>
                    </div>
                    <label className="tg-field">
                      <span>Receive language</span>
                      <select value={translationLang} onChange={(e) => setTranslationLang(e.target.value)}>
                        {[
                          ["en", "English"], ["am", "Amharic"], ["ar", "Arabic"], ["fr", "French"], ["es", "Spanish"],
                          ["de", "German"], ["it", "Italian"], ["pt", "Portuguese"], ["ru", "Russian"], ["zh-CN", "Chinese (Simplified)"],
                          ["ja", "Japanese"], ["ko", "Korean"], ["tr", "Turkish"], ["hi", "Hindi"], ["so", "Somali"], ["sw", "Swahili"]
                        ].map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                      </select>
                    </label>
                    <button
                      className={`agent-tg-blue-btn ${translationEnabled ? "" : "muted"}`}
                      style={{ width: "100%", marginTop: 10 }}
                      onClick={() => setTranslationEnabled((v) => !v)}
                    >
                      {translationEnabled ? "Translate button: On" : "Translate button: Off"}
                    </button>
                    <p className="tg-hint" style={{ marginTop: 10 }}>A Translate button appears under messages. Click it to translate only the messages you want.</p>

                    <div style={{ borderTop: "1px solid rgba(255,255,255,0.08)", marginTop: 14, paddingTop: 14 }}>
                      <label className="tg-field">
                        <span>Send language</span>
                        <select value={outgoingTranslateLang} onChange={(e) => setOutgoingTranslateLang(e.target.value)}>
                          {[
                            ["en", "English"], ["am", "Amharic"], ["ar", "Arabic"], ["fr", "French"], ["es", "Spanish"],
                            ["de", "German"], ["it", "Italian"], ["pt", "Portuguese"], ["ru", "Russian"], ["zh-CN", "Chinese (Simplified)"],
                            ["ja", "Japanese"], ["ko", "Korean"], ["tr", "Turkish"], ["hi", "Hindi"], ["so", "Somali"], ["sw", "Swahili"]
                          ].map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                        </select>
                      </label>
                      <button
                        className={`agent-tg-blue-btn ${outgoingTranslateEnabled ? "" : "muted"}`}
                        style={{ width: "100%", marginTop: 10 }}
                        onClick={() => setOutgoingTranslateEnabled((v) => !v)}
                      >
                        {outgoingTranslateEnabled ? "Translate before send: On" : "Translate before send: Off"}
                      </button>
                      <p className="tg-hint" style={{ marginTop: 10 }}>When on, your message is translated to the send language and you can preview/edit it before sending.</p>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </aside>
        )}

        {/* Far-Right Vertical Tool Rail */}
        <nav className="agent-tool-rail">
          <button
            className="tool-rail-btn"
            onClick={() => setDrawerOpen((v) => !v)}
            title={drawerOpen ? "Collapse CRM panel" : "Expand CRM panel"}
          >
            {drawerOpen ? <PanelRightClose size={18} /> : <PanelRightOpen size={18} />}
            <span>{drawerOpen ? "Expand" : "Panel"}</span>
          </button>

          <button
            className={`tool-rail-btn ${drawerOpen && drawerTab === "chat" ? "active" : ""}`}
            onClick={() => openTab("chat")}
            title="Details of the currently open Telegram chat"
          >
            <div className="tool-icon-wrap"><Info size={17} /></div>
            <span>Chat</span>
          </button>

          <button className={`tool-rail-btn ${drawerOpen && drawerTab === "leads" ? "active" : ""}`} onClick={() => openTab("leads")}>
            <div className="tool-icon-wrap"><Star size={17} /></div>
            <span>Leads</span>
          </button>

          <button className={`tool-rail-btn ${drawerOpen && drawerTab === "profile" ? "active" : ""}`} onClick={() => openTab("profile")}>
            <div className="tool-icon-wrap"><UserCheck size={17} /></div>
            <span>Profile</span>
          </button>

          <button className={`tool-rail-btn ${drawerOpen && drawerTab === "templates" ? "active" : ""}`} onClick={() => openTab("templates")}>
            <div className="tool-icon-wrap"><FileText size={17} /></div>
            <span>Replies</span>
          </button>

          <button className={`tool-rail-btn ${drawerOpen && drawerTab === "session" ? "active" : ""}`} onClick={() => openTab("session")}>
            <div className="tool-icon-wrap"><Globe size={17} /></div>
            <span>Session</span>
          </button>

          <div className="tool-rail-spacer" />

          <button className="tool-rail-btn" onClick={onToggleMute} title={muted ? "Unmute notifications" : "Mute notifications"}>
            <div className="tool-icon-wrap">{muted ? <BellOff size={17} /> : <Bell size={17} />}</div>
            <span>{muted ? "Muted" : "Alerts"}</span>
          </button>

          <button className="tool-rail-btn danger" onClick={onSignOut} title="Sign out">
            <div className="tool-icon-wrap"><LogOut size={17} /></div>
            <span>Sign out</span>
          </button>
        </nav>
      </div>

      {error && <div className="toast-error" onClick={onDismissError}><span>{error}</span><X size={15} /></div>}
      {notice && <div className="toast-info" onClick={onDismissNotice}><span>{notice}</span><X size={15} /></div>}
    </div>
  );
}
