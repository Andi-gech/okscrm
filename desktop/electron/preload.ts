import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("okscrm", {
  getSavedSession: () => ipcRenderer.invoke("auth:get-session"),
  saveSession: (session: { server: string; token: string; user: unknown }) => ipcRenderer.invoke("auth:save-session", session),
  clearSession: () => ipcRenderer.invoke("auth:clear-session"),
  setAuthState: (loggedIn: boolean) => ipcRenderer.invoke("auth:set-state", loggedIn),
  setAccounts: (accounts: unknown[]) => ipcRenderer.invoke("tg:set-accounts", accounts),
  setViewBounds: (rect: { x: number; y: number; width: number; height: number } | null) => ipcRenderer.invoke("tg:set-bounds", rect),
  activateAccount: (id: string) => ipcRenderer.invoke("tg:activate", id),
  reloadAccount: (id: string) => ipcRenderer.invoke("tg:reload", id),
  shutdownAccount: (id: string) => ipcRenderer.invoke("tg:shutdown", id),
  startAccount: (id: string) => ipcRenderer.invoke("tg:start", id),
  insertText: (text: string) => ipcRenderer.invoke("tg:insert-text", text),
  setDuplicatePeers: (accountId: string, duplicates: Record<string, unknown>, registeredIds: string[] = [], scannedIds: string[] = []) => ipcRenderer.invoke("tg:set-duplicate-peers", accountId, duplicates, registeredIds, scannedIds),
  setRegisteredPeers: (ids: string[]) => ipcRenderer.invoke("tg:set-registered-peers", ids),
  setTranslationSettings: (settings: { enabled: boolean; targetLang: string; outgoingEnabled?: boolean; outgoingLang?: string }) => ipcRenderer.invoke("tg:set-translation", settings),
  setMuted: (value: boolean) => ipcRenderer.invoke("notifications:set-muted", value),
  notify: (payload: { title: string; body: string }) => ipcRenderer.send("crm:notify", payload),
  getActiveAccount: () => ipcRenderer.invoke("tg:get-active"),
  getUnreadCounts: () => ipcRenderer.invoke("tg:get-unread-counts"),
  show: () => ipcRenderer.invoke("app:show"),
  getAppVersion: () => ipcRenderer.invoke("app:get-version"),
  getUpdateStatus: () => ipcRenderer.invoke("app:get-update-status"),
  checkForUpdates: () => ipcRenderer.invoke("app:check-update"),
  installUpdate: () => ipcRenderer.invoke("app:install-update"),
  windowMinimize: () => ipcRenderer.invoke("window:minimize"),
  windowMaximize: () => ipcRenderer.invoke("window:maximize"),
  windowClose: () => ipcRenderer.invoke("window:close"),
  windowIsMaximized: () => ipcRenderer.invoke("window:is-maximized"),
  on: (channel: string, callback: (payload: any) => void) => {
    const allowed = ["tg:active-account", "tg:account-loaded", "tg:peer-detected", "tg:incoming-message", "tg:chatlist-peers", "tg:account-unread", "tg:status", "tg:identity", "tg:session-state", "app:error", "app:update-status", "notifications:muted", "window:state"];
    if (!allowed.includes(channel)) return () => {};
    const listener = (_event: unknown, payload: any) => callback(payload);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  }
});
