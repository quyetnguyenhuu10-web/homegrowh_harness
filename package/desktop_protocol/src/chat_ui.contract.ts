/** Declarative UI rendered inside the isolated native chat container. No code/HTML crosses IPC. */
export type ChatUIProps = {
  label: string;
  value: string;
  expanded: boolean;
  x: number;
  y: number;
  brandIcon: string;
  items: { id: string; label: string; icon: string; closable?: boolean;
    indicator?: { status: "loading" | "connected"; initial?: string;
      quota?: { label: string; remainingPercent: number }[] } }[];
};
export type ChatUIAction = { action: "toggle" } | { action: "select"; value: string }
  | { action: "account-double-click" } | { action: "move"; x: number; y: number };
export type ChatUIContribution = {
  id: string;
  placement: "chat.overlay";
  component: "mode-pill";
  props: ChatUIProps;
};
export type ChatUISnapshot = ChatUIContribution & { instanceId: string };
export type ChatUIEvent = { id: string; instanceId: string; intent: ChatUIAction };
export type ChatUIHandle = { update(props: ChatUIProps): void; dispose(): void };
export type ChatUIAPI = {
  /** Mount-scoped lease. Host binds identity; updates replay after native surface remount. */
  mount(contribution: ChatUIContribution & { onAction(action: ChatUIAction): void }): ChatUIHandle;
};
