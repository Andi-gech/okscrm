export {};
declare global {
  interface Window {
    okscrm: {
      setAccounts(accounts: any[]): Promise<void>;
      setViewBounds(rect: { x: number; y: number; width: number; height: number } | null): Promise<void>;
      activateAccount(id: string): Promise<void>;
      reloadAccount(id: string): Promise<void>;
      shutdownAccount(id: string): Promise<boolean>;
      startAccount(id: string): Promise<boolean>;
      insertText(text: string): Promise<boolean>;
      setDuplicatePeers(accountId: string, duplicates: Record<string, unknown>, registeredIds?: string[], scannedIds?: string[]): Promise<boolean>;
      setRegisteredPeers(ids: string[]): Promise<boolean>;
      setTranslationSettings(settings: { enabled: boolean; targetLang: string; outgoingEnabled?: boolean; outgoingLang?: string }): Promise<void>;
      setMuted(value: boolean): Promise<boolean>;
      notify(payload: { title: string; body: string }): void;
      getActiveAccount(): Promise<string | null>;
      show(): Promise<void>;
      windowMinimize(): Promise<void>;
      windowMaximize(): Promise<boolean>;
      windowClose(): Promise<void>;
      windowIsMaximized(): Promise<boolean>;
      on(channel: string, callback: (payload: any) => void): () => void;
    };
  }
}


declare module "lucide-react";
