/** Public shape of the small Astryx-only React island inside each extension.
 * Only the scoped declarative UI lease is passed in; no Session or Host tab API. */
export type VendorTabValue = 'accounts' | 'navigation' | `chat:${string}`;
export type VendorAccountIndicator = { status: 'loading' | 'connected'; initial?: string;
  quota?: { label: string; remainingPercent: number }[] };
export type VendorChatTab = { id: string; title: string };
export type VendorTabMount = {
  /** Caller-composed presentation sink; this UI package does not know Host APIs. */
  nativeUI?: (props: VendorTabPresentation, onAction: (intent: VendorTabIntent) => void) => VendorTabLease;
  value: VendorTabValue;
  chats: readonly VendorChatTab[];
  label: string;
  /** Branding and local position key. The UI lease itself is Host-scoped. */
  extensionId?: 'codex-gateway' | 'antigravity';
  onChange(next: VendorTabValue): void;

  onAccountDoubleClick?(): void;
  accountIndicator?: VendorAccountIndicator;

};
export type MountedVendorTabs = {
  setValue(next: VendorTabValue): void;
  setState(value: VendorTabValue, chats: readonly VendorChatTab[]): void;
  setAccountIndicator(indicator: VendorAccountIndicator | undefined): void;
  dispose(): void;
};
export type VendorTabBridge = {
  mount(target: HTMLElement, options: VendorTabMount): MountedVendorTabs;
};
declare global {
  interface Window {
    hhVendorAstryxTabList?: VendorTabBridge;
  }
}

/** Island-owned presentation port, adapted to native chat UI by each extension. */
export type VendorTabPresentation = {
  label: string; value: string; expanded: boolean; x: number; y: number; brandIcon: string;
  items: { id: string; label: string; icon: string; closable?: boolean; indicator?: VendorAccountIndicator }[];
};
export type VendorTabIntent = { action: 'toggle' } | { action: 'select'; value: string }
  | { action: 'account-double-click' } | { action: 'close'; value: string } | { action: 'move'; x: number; y: number };
export type VendorTabLease = { update(props: VendorTabPresentation): void; dispose(): void };
