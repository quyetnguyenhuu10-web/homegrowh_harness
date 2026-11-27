import type { IconName } from "../icons.contract.js"
import type { ActiveConversationSession } from "../navigation/activity.public.js"
import type { ReactNode, ComponentType } from "react"
import type { ResolveFileIcon } from "../presentation_contract.contract.js"
import type { ComposerSelectionOperations } from "./selection_port.contract.js"

/** Declaration-only contract extracted from types.ts. Runtime APIs remain in their original owner. */

import type { McpMention, FileChangesRow, ImageAttachment, QueuedUserMessage, ConfirmedUserMessage } from "../presentation_contract.contract.js";

import type { RenderToolName, RenderToolPayloadMap, TodoTask } from "../tool_renderer.types.js";

export type RecoverableSend = {
  id: string;
  conversationId: string;
  text: string;
  images?: ImageAttachment[];
  mcpMentions?: McpMention[];
};

export type FolderExplorerEntry = {
  name: string;
  path: string;
  type: "directory" | "file" | "symlink" | "other";
};

export type ChatContextUsage = {
  used: number | null;
  limit: number;
};

export type Subscription = () => void;

export type Observable<T> = {
  value(): T;
  subscribe(listener: (value: T) => void): Subscription;
};

export type ChatActivityBuffer = Observable<string>;

export type MutableChatActivityBuffer = ChatActivityBuffer & {
  set(value: string): void;
};

export type ChatContextUsageBuffer = Observable<ChatContextUsage>;

export type MutableChatContextUsageBuffer = ChatContextUsageBuffer & {
  set(value: ChatContextUsage): void;
};

export type TerminalRequestBuffer = {
  push(request: {
    type: "input";
    terminalId: string;
    bytes: Uint8Array;
    source: "input";
  } | {
    type: "resize";
    terminalId: string;
    columns: number;
    rows: number;
  } | {
    /** A command-scoped user intervention; never a TerminalKill or Session cancel. */
    type: "finish_early";
    terminalId: string;
    toolCallId: string;
    sendId?: string;
    message: string;
  }): void | Promise<void>;
};

export type ToolLifecycle = {
  status: "running" | "completed" | "failed";
  startedAtMs: number;
  finishedAtMs?: number;
  token?: number;
};

export type BannerStatus = "warning" | "waring" | "success" | "error";

export type BannerNotice = {
  id: number;
  summary: string;
  raw: string;
  status: BannerStatus;
};

export type PersistenceWarning = {
  pending: number;
};

export type ErrorBannerApi = {
  show(summary: string, raw: string, status: BannerStatus): void;
  /** Returns the newest visible notice for backwards-compatible callers. */
  current(): BannerNotice | null;
  /** Returns the visible notices in oldest-to-newest order. */
  all(): readonly BannerNotice[];
  subscribe(listener: (value: readonly BannerNotice[]) => void): Subscription;
  /** Dismiss one notice, or all notices when no ID is supplied. */
  dismiss(id?: number): void;
  dispose(): void;
};

export type ChatErrorBannerRenderItem = {
  type: "error_banner";
  summary: string;
  raw: string;
  status: BannerStatus;
};

/** Original structured error. Never reduce a Send failure to a summary string. */
export type SendErrorDetail = {
  source: string; operation: string; type: string; message: string;
  data: unknown[]; causes: SendErrorDetail[];
};

export type ChatRenderItem = {
  activeSessionId?: string;
  sendId?: string;
} & (FileChangesRow | {
  type: "error";
  id: string;
  sendId: string;
  error: SendErrorDetail;
} | {
  type: "session_duration";
  id: string;
  sendId: string;
  firstAiRowAtMs: number;
  sessionEndedAtMs: number;
  /** When the user Send began, independent of how many AI rows were emitted.
   * Historic rows may omit this; the user-row timestamp is the fallback. */
  sendStartedAtMs?: number;
  /** Durable database seal, not merely the native Session finish event. */
  finalized?: boolean;
  /** Persisted, mutually exclusive feedback for this send. */
  rating?: "like" | "dislike" | null;
} | {
  type: "user";
  content: string;
  id?: string;
  inputId?: string;
  images?: ImageAttachment[];
  timestampMs?: number;
  firstAiRowAtMs?: number;
  sessionEndedAtMs?: number;
} | {
  type: "generated_image";
  images: ImageAttachment[];
  id?: string;
  status?: "running" | "generating" | "completed" | "failed";
} | {
  type: "reply";
  content: string;
  id?: string;
  streamId?: string;
  tokenStream?: {
    ownerId: string;
    frame: number;
  };
} | {
  type: "thinking";
  content: string;
  id?: string;
  streamId?: string;
  seconds?: number;
  lifecycle?: ToolLifecycle;
  tokenStream?: {
    ownerId: string;
    frame: number;
  };
} | { [K in RenderToolName]: {
  type: "tool";
  id?: string;
  name: K;
  payload: RenderToolPayloadMap[K];
  lifecycle?: ToolLifecycle;
  callId?: string;
} }[RenderToolName]);

export type WorkspaceAccessApprovalView = {
  requestId: string;
  conversationId: string;
  sendId: string;
  toolCallId?: string;
  path: string;
  reason?: string;
};

export type ExtensionDeployApprovalView = {
  requestId: string;
  conversationId: string;
  sendId: string;
  toolCallId: string;
  extensionId: string;
  install: boolean;
};
export type TerminalUnsandboxedApprovalView = {
  requestId: string;
  conversationId: string;
  sendId: string;
  toolCallId: string;
  commands: readonly string[];
  childIndex?: number;
  childId?: string;
};

export type ChatPageDirection = "older" | "newer";

export type ChatPageRequest = {
  type: "page";
  requestId: number;
  direction: ChatPageDirection;
};

export type ChatPageResponse = {
  requestId: number;
  hasMore: boolean;
  hasOlder?: boolean;
  hasNewer?: boolean;
  /** Caller refused/dropped this page. Settle UI without consuming the edge. */
  rejected?: boolean;
};

export type ChatRequestBuffer = {
  push(request: ChatPageRequest): void;
};

export type ChatRenderBufferMutation = {
  type: "splice";
  index: number;
  deleteCount: number;
  items: readonly ChatRenderItem[];
} | {
  type: "append" | "prepend";
  items: readonly ChatRenderItem[];
} | {
  type: "update";
  id: string;
  item: ChatRenderItem;
} | {
  type: "trim_start" | "trim_end";
  count: number;
} | {
  type: "clear";
};

export type ChatRenderBufferChange = {
  type: "error_banner";
  item: ChatErrorBannerRenderItem;
} | {
  type: "append" | "prepend";
  items: readonly ChatRenderItem[];
  response?: ChatPageResponse;
} | {
  type: "update";
  id: string;
  item: ChatRenderItem;
} | {
  type: "trim_start" | "trim_end";
  count: number;
} | {
  type: "clear";
} | {
  type: "batch";
  mutations: readonly ChatRenderBufferMutation[];
  direction?: ChatPageDirection;
  response?: ChatPageResponse;
};

export type ChatRenderBuffer = {
  snapshot(): readonly ChatRenderItem[];
  historyEdges?(): Readonly<{ hasOlder: boolean; hasNewer: boolean }> | undefined;
  subscribe(listener: (value: ChatRenderBufferChange) => void): Subscription;
};

export type MutableChatRenderBuffer = ChatRenderBuffer & {
  push(item: ChatRenderItem | ChatErrorBannerRenderItem): void;
  append(items: readonly ChatRenderItem[], response?: ChatPageResponse): void;
  prepend(items: readonly ChatRenderItem[], response?: ChatPageResponse): void;
  update(id: string, item: ChatRenderItem): boolean;
  trimStart(count: number): void;
  trimEnd(count: number): void;
  batch(mutations: readonly ChatRenderBufferMutation[], direction?: ChatPageDirection, response?: ChatPageResponse): void;
  reconcileSnapshot(next: readonly ChatRenderItem[], direction?: ChatPageDirection, response?: ChatPageResponse): void;
  clear(): void;
};

export type ChatInput = {
  type: "send";
  id: string;
  text: string;
  items: Record<string, unknown>;
  images?: ImageAttachment[];
  mcpMentions?: McpMention[];
  conversationId?: string;
};

export type ChatInputBuffer = {
  push(input: ChatInput, onPrepared?: () => void): void | boolean | Promise<boolean>;
};

export type ChatQueuedDrafts = {
  drafts: readonly QueuedUserMessage[];
  /** Brief display-only receipts, emitted only after a native Request proof. */
  confirmed?: readonly ConfirmedUserMessage[];
  onRemove(draftId: string): void | Promise<void>;
  onConfirm(draftId: string): void | Promise<void>;
  onEdit?(draftId: string, text: string): void | Promise<void>;
};

export type ChatComposerModelItem = {
  kind: "model";
  id: string;
  label: string;
  selectedIndex?: number;
  models: readonly ModelMenuItem[];
};

export type ChatComposerContextWindowItem = {
  kind: "context_window";
  usageBuffer: ChatContextUsageBuffer;
};

export type ChatComposerModelSelection = {
  model_id: string;
  reasoning_effort?: string;
};

export type ChatComposerMcp = McpMention;

export type ModelMenuItem = {
  model_id: string;
  name: string;
  provider: string;
  description?: string;
  context_limit?: number;
};

export type ChatContainerMenuData = {
  models: readonly (ModelMenuItem & {
    reasoning_efforts?: readonly string[];
    reasoning_effort?: string;
  })[];
  activeModelId: string;
  contextUsageBuffer: ChatContextUsageBuffer;
};

export type ChatComposerOption<T = unknown> = { label: string; description?: string; value: T; icon?: IconName }

export type ChatComposerSelectItem<T = unknown> = {
  kind?: "select"; id: string; label: string; options: readonly ChatComposerOption<T>[]
  selectedIndex?: number
  /** Explicitly place this caller-defined selection beside the + button. */
  placement?: "permission"
  dependsOn?: {
    id: string; optionsByValue: Readonly<Record<string, readonly ChatComposerOption<T>[]>>
    selectedIndexByValue?: Readonly<Record<string, number>>
  }
}

export type ChatComposerItem = ChatComposerSelectItem | ChatComposerModelItem | ChatComposerContextWindowItem

export type ChatComposerAddItem = {
  id: string
  label: string
  description?: string
  icon: IconName
  disabled?: boolean
}

export type ChatComposerProps = {
  selectionCore: ChatContainerOptions["selectionCore"]
  composerItems: readonly ChatComposerItem[]
  inputBuffer: ChatInputBuffer
  recoveredSend?: { revision: number; input: RecoverableSend }
  imageUrl?: (id: string) => string
  queuedDrafts?: ChatQueuedDrafts
  restoredModelSelection?: ChatComposerModelSelection
  unavailableModelId?: string
  onModelSelectionChange?: (selection: { model_id: string; reasoning_effort?: string }) => void
  onComposerSelectionSnapshot?: (items: Record<string, unknown>) => void
  onAccessSelectionChange?: (access: string) => void
  /** Permission intent only: Chat Workspace Backend validates/persists it. */
  onPermissionSelectionChange?: (field: "access" | "filesystem_mode" | "host_loopback", value: string | boolean) => void
  onHostLoopbackSelectionChange?: (enabled: boolean) => void
  readOnlyFolders?: readonly string[]
  listDirectory?: (path: string) => Promise<FolderExplorerEntry[]>
  resolveFileIcon?: ResolveFileIcon
  readonlyDirectoryChange?: { directories: (string | null)[]; revision: number }
  initialExplorerRoot?: string
  onReadOnlyFoldersChange?: (paths: string[]) => void | Promise<void>
  pendingWorkspaceAccess?: readonly WorkspaceAccessApprovalView[]
  onWorkspaceAccessDecision?: (requestId: string, allow: boolean) => void
  pendingExtensionDeploy?: readonly ExtensionDeployApprovalView[]
  onExtensionDeployDecision?: (requestId: string, allow: boolean) => void
  pendingTerminalUnsandboxed?: readonly TerminalUnsandboxedApprovalView[]
  onTerminalUnsandboxedDecision?: (requestId: string, allow: boolean) => void
  todoTasks?: readonly TodoTask[]
  activeSession?: ActiveConversationSession | null
  canSend?: boolean
  canCancel?: boolean
  onPause?: () => Promise<void>
  onResume?: () => Promise<void>
  loading?: boolean
  modelCatalogLoading?: boolean
  addPanelItems?: readonly ChatComposerAddItem[]
  onAddPanelSelect?: (id: string) => void
  connectedMcpServers?: readonly ChatComposerMcp[]
  onAddPanelOpen?: () => void
  uploadImage?: (file: File, onProgress: (loaded: number, total: number) => void) => Promise<ImageAttachment>
  onImageError?: (message: string, cause: unknown, operation: "composer_image" | "image_upload" | "send") => void
  placeholder?: string
  /** @deprecated Compatibility only; Send never controls transcript scroll. */
  pinToBottom?: () => void
  onPageUp?: () => boolean
  onPageDown?: () => boolean
}

export type ChatContainerOptions = {
  /** The embedding application composes the independent Composer Public capability. */
  composerComponent: ComponentType<ChatComposerProps>
  selectionCore: ComposerSelectionOperations<
    ChatComposerItem, ChatComposerOption, ChatComposerModelSelection, ModelMenuItem
  >
  /** Presentation owner. Navigation is composed independently by the caller. */
  conversationId?: string
  /** Recovery is issued by the UI Send owner. */
  recoveredSend?: { revision: number; input: RecoverableSend }
  /** Caller-owned conversation title; does not belong to the transcript buffer. */
  conversationTitle?: string
  /** Embeds may omit the whole header: Host tab chrome then displays the
   * conversation title. Default true preserves the standalone SDK UI. */
  showHeader?: boolean
  /** Caller creates a chat for the selected conversation's repository. */
  onNewConversation?: () => void
  /** The surrounding Desktop layout owns the panel; ChatContainer only emits a click. */
  onRightPanelToggle?: () => void
  rightPanelOpen?: boolean
  /** Chat renders only an Overview anchor; the permanent Right Panel action belongs to Host. */
  hostOverviewAnchor?: boolean
  /** Caller mounts/disposes its own action in this presentation-only outlet. */
  mountOverviewAction?: (slotId: string) => (() => void)
  /** Only the caller decides whether the current chat accepts Send. */
  canSend?: boolean
  /** Current conversation has an active Session. Cancel targets its owner ID. */
  canCancel?: boolean
  onPause?: () => Promise<void>
  onResume?: () => Promise<void>
  /** Trusted active Session metadata; never infer a new Session from historical rows. */
  activeSession?: ActiveConversationSession | null
  /** The lifecycle owner has lost proof of current activity. Preserve rows, suspend live presentation. */
  activityUnconfirmed?: boolean
  /** The application owns exact Send liveness, including optimistic intents. */
  isSendLive?: (sendId: string) => boolean
  /** Terminal evidence stopped the live presentation; a durable seal may still be pending. */
  activityEnded?: boolean
  /** Normal Session finish awaiting native EOF/durable projection. The lifecycle
   * owner withdraws this exact Send on failure, cancellation or replacement. */
  finalizingSend?: { sendId: string; startedAtMs?: number; endedAtMs?: number }
  renderBuffer: ChatRenderBuffer
  /** Backend-authorized file Undo request; presentation never reads or edits files. */
  onUndoFiles?: (conversationId: string, sendId: string) => Promise<void>
  /** Backend-authorized DB export through the last AI row, including original tool JSON. */
  onCopySession?: (sendId: string) => Promise<void>
  /** Persisted feedback for one finalized send; the caller owns all DB access. */
  onRateSession?: (sendId: string, rating: "like" | "dislike" | null) => Promise<void>
  /** Caller-owned loading phases. Existing streamed rows remain visible. */
  transcriptLoading?: boolean
  composerLoading?: boolean
  /** Catalog readiness belongs to the caller; opening its popup stays immediate. */
  modelCatalogLoading?: boolean
  /** Optional overlay inside the message viewport. The composer stays mounted. */
  transcriptOverlay?: ReactNode
  /** Optional, presentation-only FlowToken fade for live assistant replies. */
  streamAnimation?: "flowtoken-fade"
  /** Follow TUI's pinned-bottom/anchor scroll behavior and retain the status row. */
  scrollMode?: "tui"
  terminalRequestBuffer?: TerminalRequestBuffer
  inputBuffer: ChatInputBuffer
  queuedDrafts?: ChatQueuedDrafts
  /** Base directory only for displaying absolute tool-path tooltips; no filesystem access. */
  workspacePath?: string
  /** Caller-owned action for the repository link on an empty conversation. */
  onOpenRepository?: (path: string) => void
  errorBanner?: ErrorBannerApi
  persistenceWarning?: PersistenceWarning | null
  /** UI runtime supplies a platform clipboard operation; browser callers may omit it. */
  copyText?: (text: string) => Promise<void>
  requestBuffer?: ChatRequestBuffer
  activityBuffer?: ChatActivityBuffer
  composerItems?: readonly ChatComposerItem[]
  /** Reinitialize only the composer when an async caller restores its saved selections.
   * Do not remount ChatContainer: transcript scroll, paging and its loading overlay stay independent. */
  composerSelectionKey?: string
  /** Fresh backend read for this view. Apply once, overriding local model defaults
   * without remounting the draft. Every conversation open supplies a new snapshot. */
  restoredModelSelection?: ChatComposerModelSelection
  /** Explicitly unavailable persisted selection: retain its label, require a user choice. */
  unavailableModelId?: string
  /** User-initiated model/reasoning change; persistence belongs to the caller. */
  onModelSelectionChange?: (selection: { model_id: string; reasoning_effort?: string }) => void
  /** Ephemeral Composer choices for tool-originated Sends targeting this conversation. */
  onComposerSelectionSnapshot?: (items: Record<string, unknown>) => void
  /** The Desktop owner persists permission changes independently of Send. */
  onAccessSelectionChange?: (access: string) => void
  /** Generic caller transport, no permission-policy decisions inside Composer. */
  onPermissionSelectionChange?: (field: "access" | "filesystem_mode" | "host_loopback", value: string | boolean) => void
  /** The Desktop owner persists host loopback permission independently of Internet access. */
  onHostLoopbackSelectionChange?: (enabled: boolean) => void
  /** Directory entries for the read-only explorer. */
  // Separate from GitHub; the Chat Workspace backend owns enumeration and watcher.
  /** Directories supplied by the package backend one level at a time, never file contents. */
  listDirectory?: (path: string) => Promise<FolderExplorerEntry[]>
  /** App-provided icon theme. Independent SDK consumers may omit this. */
  resolveFileIcon?: ResolveFileIcon
  readonlyDirectoryChange?: { directories: (string | null)[]; revision: number }
  /** Host-validated folder list, independent of the active workspace. */
  readOnlyFolders?: readonly string[]
  onReadOnlyFoldersChange?: (paths: string[]) => void | Promise<void>
  /** Trusted Host requests: rendered inside the matching public tool group. */
  pendingWorkspaceAccess?: readonly WorkspaceAccessApprovalView[]
  onWorkspaceAccessDecision?: (requestId: string, allow: boolean) => void
  pendingExtensionDeploy?: readonly ExtensionDeployApprovalView[]
  onExtensionDeployDecision?: (requestId: string, allow: boolean) => void
  pendingTerminalUnsandboxed?: readonly TerminalUnsandboxedApprovalView[]
  onTerminalUnsandboxedDecision?: (requestId: string, allow: boolean) => void
  menuData?: ChatContainerMenuData
  /** Additional + actions, alongside image upload and connected MCP references. */
  addPanelItems?: readonly ChatComposerAddItem[]
  /** Caller owns all actions (attachment, search, etc.); the UI only emits IDs. */
  onAddPanelSelect?: (id: string) => void
  /** Chat Workspace's authoritative catalog, filtered to ready connections. */
  connectedMcpServers?: readonly ChatComposerMcp[]
  onAddPanelOpen?: () => void
  /** Binary upload belongs to the Desktop transport, not the display component. */
  uploadImage?: (file: File, onProgress: (loaded: number, total: number) => void) => Promise<ImageAttachment>
  imageUrl?: (id: string) => string
  /** Original cause is forwarded unmodified for caller-owned normalization. */
  onImageError?: (message: string, cause: unknown, operation: "composer_image" | "image_upload" | "send") => void
  placeholder?: string
}
