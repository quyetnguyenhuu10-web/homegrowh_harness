import type { ChatUIAPI } from "./chat_ui.contract.js";
export type { ChatUIAPI, ChatUIProps, ChatUIAction, ChatUIContribution, ChatUIHandle, ChatUISnapshot, ChatUIEvent } from "./chat_ui.contract.js";
/** Declaration-only contract extracted from protocol.public.ts. Runtime APIs remain in their original owner. */

export type OverviewContribution = {
  enabled: true;
  label: string;
  icon: string;
  summary: "diff" | "text";
  action: "open-extension";
  target: string;
  /** Optional extension-owned display labels; label remains the fallback. */
  labels?: Partial<Record<DisplayLanguage, string>>;
};

export type OverviewSummary = {
  state: "ready";
  kind: "diff";
  additions: number;
  deletions: number;
  detail?: string;
} | {
  state: "ready";
  kind: "text";
  text: string;
  localizations?: Partial<Record<DisplayLanguage, string>>;
} | {
  state: "loading" | "unavailable" | "error";
  message: string;
  localizations?: Partial<Record<DisplayLanguage, string>>;
};

/** Host-scoped capability. Identity is never accepted in extension payloads. */
export type VendorConversationPresentation = "chat" | "overlay";
export type VendorConversationAPI = {
  readonly ui: ChatUIAPI;
  /** Optional Web Host capability. Unlike Desktop's extension_panel target,
   * a browser has exactly one primary ChatContainer, owned by Chat Workspace.
   * Extensions may request an authorized conversation selection; they never
   * create or own a browser chat viewport. Absent in Desktop Host. */
  readonly web?: {
    openInPrimaryChat(input: { conversationId: string }): Promise<void>;
  };
  /** Set by Host when navigation requested a specific existing conversation. */
  readonly initialConversationId?: string;
  create(input: { repositoryPath: string }): Promise<{ conversationId: string }>;
  list(input: { repositoryPath: string }): Promise<Conversation[]>;
  /** Query through Chat Workspace, never through a persistence SDK in the extension. */
  query(input?: { extensionId?: string; repositoryPath?: string }): Promise<Conversation[]>;
  /** Mount-scoped conversation buffer. Replays the latest Workspace catalog on
   * registration, then publishes complete snapshots on catalog changes (including
   * an empty list after deletion). Host filters by the granted vendor identity;
   * callers own the returned disposer. No polling or extension-side persistence. */
  subscribeConversations(listener: (conversations: Conversation[]) => void): () => void;
  /** Mount-scoped repository buffer shared by vendor navigation canvases.
   * Replays the authoritative Workspace repository list when ready, then pushes
   * full snapshots only when repositories are added or removed. Repositories
   * may contain other vendors' conversations; the Host grant controls access.
   * Each listener owns its disposer; no polling or extension-side persistence. */
  subscribeRepositories(listener: (repositories: { path: string; name: string }[]) => void): () => void;
  /** Chat Workspace resolves the current, authoritative title for this
   * extension's conversation. Not a cached extension-side label. */
  getTitle(input: { conversationId: string }): Promise<string>;
  /** Mount-scoped replay buffer, like active repository subscriptions. Receives
   * the selected conversation on registration, selection and catalog changes.
   * Workspace owns the snapshot; disposal removes the listener. */
  subscribeTitles(listener: (value: { conversationId: string; title: string }) => void): () => void;
  /** Host reserves the extension's tab bar and toggles native chat visibility.
   * chat: keep the renderer shown beneath the tabs;
   * overlay: account management or conversation navigation tab is visible.
   * Never closes the Session or destroys its renderer. */
  setPresentation(mode: VendorConversationPresentation): void;
  repositories(): Promise<{ path: string; name: string }[]>;
  open(input: { conversationId: string; target: "extension_panel" }): Promise<void>;
  close(input: { conversationId: string }): Promise<void>;
};
export type VendorConversationSurface = {
  /** Host-granted inline outlet within the existing extension tab, never a tab request. */
  extensionId: string;
  surfaceId: string;
  slotId: string;
};
export type VendorConversationWorkspacePort = {
  open(conversation: Conversation, surface: VendorConversationSurface): Promise<void>;
  close(surfaceId: string, conversationId?: string): void;
};

export type EmbeddedViewContext = {
  runtimeId: string;
  slotIds: Record<string, string>;
  assetBase: string;
  /** Scoped to this mount; invalidated by the existing view disposer, never a new lifecycle. */
  publishOverview?: (summary: OverviewSummary) => void;
  conversations?: VendorConversationAPI;
};

/** Host owns tab identity/outlet only. Page IDs and content belong to the registered owner.
 * Closing a page releases presentation, never an owner's backend runtime. */
export type HostPage = { id: string; title: string }
export type HostPageCommand = { action: "activate" | "close"; tabKey: number; pageId: string; slotId: string }
export type HostPagePort = {
  register(ownerId: string, receive: (command: HostPageCommand) => void): () => void
  open(ownerId: string, page: HostPage): void
  update(ownerId: string, page: HostPage): void
  close(ownerId: string, pageId: string): void
}

/** A presentation lease for a real Electron child WebContentsView.
 * Chat Workspace remains the only owner of its conversation and transport.
 * The Host resolves slotId against its live DOM before allocating the view. */
export type ChatSurfaceDescriptor = {
  surfaceId: string;
  slotId: string;
  conversationId: string;
  kind: "primary" | "sidebar" | "vendor";
  /** An unbound primary surface has no conversation ID until its first Send. */
  draftRepositoryPath?: string;
  /** Only a sidebar whose authoritative conversation has chat_vendor may set
   * this identity. It receives the already-mounted extension's UI contributions
   * in the native sidebar guest; it does not create another conversation or Session. */
  vendorExtensionId?: string;
};
export type ChatSurfaceBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
  borderRadius: number;
};
export type ChatSurfacePort = {
  open(surface: ChatSurfaceDescriptor): Promise<void>;
  close(surfaceId: string): Promise<void>;
  onPromoted?(listener: (value: { surfaceId: string; conversationId: string }) => void): () => void;
};
export type ChatSurfaceNavigationIntent = {
  type: "new_conversation";
  repositoryPath: string;
};

export type DisplayLanguage = "vi" | "en";

/** Private workspace font HTTP metadata; content-addressed bytes remain backend-owned. */
export type CustomFont = {
  id: string;
  family: string;
  name: string;
  format: "ttf" | "otf" | "woff" | "woff2";
  size: number;
};

/** Full presentation override record. Empty strings select renderer defaults.
 * Fonts are trimmed, <=160 characters, without controls or ;{}<>\\().
 * Colors are empty or #RRGGBB and persisted uppercase. */
export type TextAppearance = Record<"ai" | "user" | "tool" | "repository" | "conversation", {
  fontFamily: string;
  color: string;
}>;

export type EmbeddedViewContribution = {
  extensionId: string;
  viewIds: string[];
  language?: {
    setLocale(locale: DisplayLanguage): void;
  };
  /** Extension-owned policy for switching to another extension. */
  switchLifecycle?: "retain" | "dispose";
  /** One mounted extension may own multiple independent Host tab pages.
   * Host sends keyed open/activate/close events; X alone disposes a page. */
  tabMode?: "independent";
  mount(context: EmbeddedViewContext): () => void;
};

export type WorkspaceDescriptor = {
  pluginId: string;
  runtimeEntry: string;
  rendererEntry: string;
  embeddedScript: string;
  embeddedStyle: string;
};

export type DesktopPanelState = {
  panel: "closed" | "loading" | "ready";
  rail: boolean;
};

export type AttachmentAsset = {
  id: string;
  mime: string;
  size: number;
};

export type ImageAttachment = AttachmentAsset & {
  kind?: "image";
};

export type McpMention = {
  serverId: string;
  name: string;
};

export type ChatInput = {
  type: "send";
  id: string;
  text: string;
  /** Send carries model selection only; Workspace persists tool policy and
   * permissions using its own APIs before the Root request. */
  items: Record<string, unknown>;
  images?: ImageAttachment[];
  mcpMentions?: McpMention[];
  conversationId?: string;
};

export type InterventionInput = {
  id: string;
  text: string;
  conversationId: string;
};

export type QueuedUserMessage = InterventionInput & {
  type: "intervention";
  status: "queued" | "submitting";
};

export type ConfirmedUserMessage = Pick<QueuedUserMessage, "id" | "text" | "conversationId">;

export type FilesystemMode = "workspace_rw_deny" | "workspace_rw_ask" | "workspace_rw_auto" | "workspace_ro_ask";

export type WorkspaceAccessApproval = {
  requestId: string;
  conversationId: string;
  sendId: string;
  toolCallId: string;
  path: string;
  reason?: string;
};

export type ExtensionDeployApproval = {
  requestId: string;
  conversationId: string;
  sendId: string;
  toolCallId: string;
  extensionId: string;
  install: boolean;
};
export type TerminalUnsandboxedApproval = {
  requestId: string;
  conversationId: string;
  sendId: string;
  toolCallId: string;
  commands: string[];
  childIndex?: number;
  childId?: string;
};

export type ChatPageRequest = {
  type: "page";
  requestId: number;
  direction: "older" | "newer";
};

export type ChatPageResponse = {
  requestId: number;
  hasMore: boolean;
  hasOlder?: boolean;
  hasNewer?: boolean;
};

export type Lifecycle = {
  status: "running" | "completed" | "failed";
  startedAtMs: number;
  finishedAtMs?: number;
};

export type FileChange = {
  path: string;
  additions: number;
  deletions: number;
  edits: number;
};

export type ConversationActivityEvent = {
  conversationId: string;
  sendId: string;
  status: "running" | "completed" | "failed";
  /** Only failed pre-request Sends retract the user row. Provider failure after
   * request_start MUST retain the user turn for deterministic model history. */
  retractUserMessage?: true;
  /** Session identity, start time and exact initiating User prompt. Present on running sends. */
  startedAtMs?: number;
  prompt?: string;
  pauseState?: "pausing" | "paused" | "resuming";
  /** Presentation has ended; status remains the authoritative Send receipt. */
  presentationEnded?: true;
  finalizing?: { startedAtMs?: number; endedAtMs?: number };
  cancelLifecycle?: Extract<HostEvent, { type: "send_lifecycle"; kind: "send_cancel_requested" | "send_cancel_failed" | "send_cancel_confirmed" }>;
};

export type ContextUsage = {
  used: number;
  limit: number;
};

export type ModelMenuItem = {
  model_id: string;
  name: string;
  provider: string;
  context_limit?: number;
  multimodal?: string[];
};

export type Conversation = {
  /** Association, never extension ownership of history or Session. */
  chat_vendor?: { extension_id: string };
  id: string;
  repositoryPath: string;
  title: string;
};

export type DesktopNavigationLocation = {
  view: "home" | "mcp" | "personalization";
  conversationId: string;
};

export type Model = ModelMenuItem & {
  extension_id?: string;
  reasoning_efforts: string[];
  reasoning_effort?: string;
};

export type ExtensionModelRegistration = {
  model_id: string;
  name: string;
  active_endpoint: string;
  credential_id: string;
  /** Extension owns this provider, including its transport, in RAM. */
  provider_id: string;
  protocol_id: string;
  transport_id: "http_sse";
  context_limit: number;
  compact_threshold: number;
  include_thinking_in_history: boolean;
  reasoning_efforts: string[];
  /** Render compaction as a transcript (default true); false keeps native request context. */
  transcript?: boolean;
  reasoning_effort?: string;
  multimodal?: string[];
};

export type ActiveModelSelection = {
  model_id: string;
  reasoning_effort?: string;
};

export type McpServer = {
  id: string;
  name: string;
  description?: string;
  connected: boolean;
};

export type McpCatalog = {
  revision: number;
  servers: McpServer[];
};

export type McpCreate = {
  name: string;
  description: string;
  connection: {
    kind: "server_url";
    url: string;
  } | {
    kind: "tunnel";
    tunnelId: string;
    endpointUrlTemplate: string;
  } | {
    kind: "stdio";
    command: string;
    args: string[];
    cwd?: string;
    env?: Record<string, string>;
  };
  authentication: "none";
  protocolVersion: "2025-11-25" | "2026-07-28";
};

export type Access = {
  id: string;
  filesystem_access: "read_write";
  network_access: "none" | "internet_client";
};

export type DesktopRequest = {
  /** Host-only operation; extension identity is bound by the Host capability. */
  method: "vendor_conversation";
  action: "create" | "list" | "query" | "repositories" | "authorize" | "title";
  extensionId: string;
  repositoryPath?: string;
  conversationId?: string;
  hostAuthorization?: string;
} | {
  method: "bootstrap";
  knownModelCatalogToken?: string;
} | {
  /** Viewport-independent Session activity for navigation recovery after SSE gaps. */
  method: "activity_snapshot";
} | {
  method: "shutdown";
} | {
  method: "models_reserve";
  namespaces: {
    extensionId: string;
    prefixes: string[];
  }[];
  hostAuthorization?: string;
} | {
  method: "models_register";
  extensionId: string;
  models: ExtensionModelRegistration[];
  /** Host-declared namespace for a newly published extension. Atomically claimed with models. */
  prefixes?: string[];
  hostAuthorization?: string;
} | {
  method: "models_unregister";
  extensionId: string;
  hostAuthorization?: string;
} | {
  method: "models_refresh";
  hostAuthorization?: string;
} | {
  method: "mcp_list";
} | {
  method: "mcp_create";
  server: McpCreate;
} | {
  method: "mcp_connect";
  mcpId: string;
  connected: boolean;
}
/** Native Host requests trusted active repository metadata for a panel mount. */ | {
  method: "panel_context";
  hostAuthorization?: string;
  conversationId: string;
}
/** Read the durable model selection; fallback is returned for UI only, never written. */ | {
  method: "open";
  conversationId: string;
  viewId: string;
  /** Additional viewport; does not change primary selection. */
  secondary?: boolean;
} | {
  /** Presentation cleanup only; never closes a Session or native runtime. */
  method: "release_view";
  conversationId: string;
  viewId: string;
} | {
  method: "resync";
  conversationId: string;
  viewId: string;
} | {
  method: "set_collapsed_repositories";
  paths: string[];
} | {
  /** Lightweight, read-only recovery of appearance after a suspended
   * WebContentsView misses an SSE preferences event. */
  method: "get_ui_preferences";
} | {
  method: "set_ui_preferences";
  preferences: {
    locale: "vi" | "en";
    showTodoList: boolean;
    showThinking?: boolean;
    userBubbleColor: string;
    /** Empty/unset keyword color inherits the Tool text color. */
    webKeywordColor?: string;
    /** Omission preserves saved overrides on updates; legacy absence uses renderer defaults. */
    textAppearance?: TextAppearance;
    maxRequestRetries?: number;
  };
} | {
  method: "get_access";
  conversationId: string;
} | {
  method: "set_access";
  conversationId: string;
  access: string;
} | {
  /** Generic Composer permission intent. Workspace Backend validates and
   * persists the field; the renderer does not classify permission values. */
  method: "set_permission";
  conversationId: string;
  field: "access" | "filesystem_mode" | "host_loopback";
  value: string | boolean;
} | {
  method: "get_filesystem_mode";
  conversationId: string;
} | {
  method: "set_filesystem_mode";
  conversationId: string;
  mode: FilesystemMode;
} | {
  method: "get_read_only_folders";
  conversationId: string;
} | {
  /** Chat owns File Explorer directory listing, not Root's native Session/DB. */
  method: "list_directory";
  conversationId: string;
  path: string;
} | {
  method: "set_read_only_folders";
  conversationId: string;
  paths: string[];
} | {
  method: "get_host_loopback";
  conversationId: string;
} | {
  method: "set_host_loopback";
  conversationId: string;
  enabled: boolean;
} | {
  method: "workspace_access_pending";
} | {
  method: "workspace_access_decision";
  conversationId: string;
  requestId: string;
  allow: boolean;
} | {
  method: "extension_deploy_pending";
} | {
  method: "extension_deploy_decision";
  conversationId: string;
  requestId: string;
  allow: boolean;
} | {
  method: "terminal_unsandboxed_pending";
} | {
  method: "terminal_unsandboxed_decision";
  conversationId: string;
  requestId: string;
  allow: boolean;
} | {
  method: "create";
  repositoryPath: string;
  intentId?: string;
  select?: boolean;
} | {
  method: "remember_repository";
  repositoryPath: string;
  selectNewChat?: boolean;
}
/** Update the durable display title without changing conversation history. */ | {
  method: "rename_conversation";
  conversationId: string;
  title: string;
}
/** Resolve the database file path for an existing conversation ID. */ | {
  method: "get_conversation_database_path";
  conversationId: string;
}
/** Permanently remove one idle conversation; never remove its workspace. */ | {
  method: "delete_conversation";
  conversationId: string;
} | {
  method: "send";
  input: ChatInput;
} | {
  /** Private localhost-only pull: Workspace Backend executes the next
   * provider-authored ready tool; Root Backend never invokes Tool Dispatcher. */
  method: "tool_dispatch_next";
} | {
  /** Exact unmodified native Tool Dispatcher response for one issued call. */
  method: "tool_dispatch_result";
  id: string;
  result: {
    value: { tool_call: unknown; result_message: unknown };
    error: null;
  } | {
    value: null;
    error: { source: string; operation: string; type: string; message: string;
      data: unknown[]; causes: unknown[] };
  };
} | {
  /** Chat Workspace acknowledges resident init BEFORE Root starts model HTTP. */
  method: "tool_dispatch_started";
  id: string;
  result: {
    value: true;
    error: null;
  } | {
    value: null;
    error: { source: string; operation: string; type: string; message: string;
      data: unknown[]; causes: unknown[] };
  };
} | {
  /** Native dispatcher event, separate from and never modifying tool_result. */
  method: "tool_dispatch_event";
  id: string;
  event: {
    package: string;
    level: "trace" | "debug" | "info" | "warning" | "error" | "critical";
    type: string;
    references: { type: string; value: string }[];
    data: unknown;
  };
} | {
  method: "composer_snapshot";
  conversationId: string;
  viewId: string;
  /** Unsent model choice only; no permission or tool policy fields. */
  items: Record<string, unknown>;
} | {
  method: "queue_draft";
  input: InterventionInput;
} | {
  method: "draft_queue_list";
  conversationId: string;
} | {
  method: "remove_draft";
  conversationId: string;
  draftId: string;
} | {
  method: "confirm_draft";
  conversationId: string;
  draftId: string;
  /** Trusted Server native correlation ID; optional for legacy Desktop. */
  requestId?: string;
} | {
  method: "edit_draft";
  conversationId: string;
  draftId: string;
  text: string;
} | {
  method: "cancel";
  conversationId: string;
} | {
  method: "pause" | "resume";
  conversationId: string;
  sendId: string;
} | {
  /** Stop one in-flight non-PTY TerminalRun with the user's optional explanation. */
  method: "terminal_finish_early";
  conversationId: string;
  sendId: string;
  toolCallId: string;
  terminalId: string;
  message?: string;
} | {
  method: "undo_files";
  conversationId: string;
  sendId: string;
} | {
  /** Read one fully finalized Send directly from its database, preserving
   * original tool-call and tool-result JSON rather than projected model text. */
  method: "copy_session_raw";
  conversationId: string;
  sendId: string;
  /** Backend-owned bounded page cursor. Omission selects the first page. */
  cursor?: string;
} | {
  /** Store mutually exclusive persisted feedback for a finalized Send only. */
  method: "rate_session";
  conversationId: string;
  sendId: string;
  rating: "like" | "dislike" | null;
} | {
  method: "page";
  conversationId: string;
  viewId: string;
  page: ChatPageRequest;
};

export type RequestEnvelope = {
  version: 1;
  id: string;
  request: DesktopRequest;
};

/** Wire representation of the canonical six-field HHError contract.
 * Equality to @hh/error-contract is compiler-tested; no runtime normalizer lives here. */
export type ProtocolError = {
  source: string;
  operation: string;
  type: string;
  message: string;
  data: unknown[];
  causes: ProtocolError[];
};
type HHError = ProtocolError;

export type FileUndoResult = { path: string; ok: boolean; error: HHError | null; note: string; replace_attempted: boolean; at: number;
  /** Exact zero-based index into the Send's persisted edit_file manifest. */
  editIndex?: number }

export type FileUndoAttempt = { id: string; startedAt: number; finishedAt?: number;
  status: "running" | "settled" | "completed"; results: FileUndoResult[] }

export type FileChangesRow = { id: string; type: "file_changes"; conversationId: string; sendId: string;
  files: FileChange[]; additions: number; deletions: number;
  undo: { status: "idle" | "running" | "settled" | "completed"; history: FileUndoResult[];
    attempts: FileUndoAttempt[]; remaining: number } }

export type ChatRenderItem = { activeSessionId?: string; sendId?: string } & (
  | { id: string; type: "error"; sendId: string; error: HHError }
  | { id?: string; type: "user"; inputId?: string; content: string; images?: ImageAttachment[];
      timestampMs?: number; firstAiRowAtMs?: number; sessionEndedAtMs?: number }
  | { id?: string; type: "generated_image"; images: ImageAttachment[];
      status?: "running" | "generating" | "completed" | "failed" }
  | { id?: string; type: "reply"; content: string; streamId?: string; tokenStream?: { ownerId: string; frame: number } }
  | { id?: string; type: "thinking"; content: string; streamId?: string; seconds?: number; lifecycle?: Lifecycle; tokenStream?: { ownerId: string; frame: number } }
  | FileChangesRow
  /** One durable terminal row per Send, sourced from the first actual AI row
   * event and paired native Session end. Never infer from React paint. */
  | { id: string; type: "session_duration"; sendId: string;
      firstAiRowAtMs: number; sessionEndedAtMs: number;
      /** Actual user Send time, not the timestamp of the first AI row. */
      sendStartedAtMs?: number;
      /** Only after the last SQLite write and durable seal, NOT native EOF. */
      finalized?: boolean; rating?: "like" | "dislike" | null }
  | { id?: string; type: "tool"; name: string; callId?: string; payload: Record<string, unknown>; lifecycle?: Lifecycle })

export type ChatRenderBufferMutation =
  | { type: "append" | "prepend"; items: readonly ChatRenderItem[] }
  | { type: "update"; id: string; item: ChatRenderItem }
  | { type: "trim_start" | "trim_end"; count: number } | { type: "clear" }

export type ChatRenderBufferChange = ChatRenderBufferMutation
  | { type: "append" | "prepend"; items: readonly ChatRenderItem[]; response?: ChatPageResponse }
  | { type: "batch"; mutations: readonly ChatRenderBufferMutation[]; direction?: "older" | "newer"; response?: ChatPageResponse }
  | { type: "error_banner"; item: { type: "error_banner"; summary: string; raw: string; status: "error" | "warning" | "waring" | "success" } }

export type PersistenceIssue = { pending: number; failure: HHError }

export type Bootstrap = { conversations: Conversation[]; models: Model[]; accessOptions: Access[];
  repositoryPaths?: string[];
  newChatRepositoryPath?: string | null;
  selectedId: string; activeModelId: string; activeSends: ConversationActivityEvent[];
  pendingWorkspaceAccess: WorkspaceAccessApproval[];
  pendingExtensionDeploy?: ExtensionDeployApproval[];
  pendingTerminalUnsandboxed?: TerminalUnsandboxedApproval[];
  persistenceIssues?: { conversationId: string; issue: PersistenceIssue }[];
  modelCatalogToken?: string; modelCatalogRevision?: number;
  collapsedRepositories?: string[];
  uiPreferences?: { locale: "vi" | "en"; showTodoList: boolean; showThinking?: boolean; userBubbleColor: string;
    webKeywordColor?: string;
    textAppearance?: TextAppearance;
    maxRequestRetries?: number } }

export type BootstrapWire = Omit<Bootstrap, "models"> & {
  models?: Model[]; modelCatalogToken?: string; modelCatalogRevision?: number
}

export type DesktopResync = { conversationId: string; viewId: string; atTail: boolean;
  hasOlder?: boolean; hasNewer?: boolean;
  rows: ChatRenderItem[]; activities: ConversationActivityEvent[]; status: string;
  conversations: Conversation[]; usage?: ContextUsage; persistenceIssue?: PersistenceIssue | null;
  errorNotices?: { id: string; error: HHError }[] }

/** Root-issued identity for a Rust cancellation attempt or abandonment. */
type SessionLifecycleOrigin = {
  occurrenceId: string; timestampMs: number; phase: "pre_native" | "native" | "post_native";
  trigger: string; operation: string; activity: string; activeRequestId?: string;
  cancelId?: string; requestId?: string; commandId?: string;
}

export type HostEvent =
  /** Renderer-local notice emitted only when EventSource reconnects. */
  | { type: "resync_required" }
  | { type: "render"; conversationId: string; viewId: string; change: ChatRenderBufferChange }
  /** Exact Send-scoped evidence; does not authorize lease release or persistence. */
  | ({ type: "send_lifecycle"; conversationId: string; sendId: string } & (
      | { event: { source: string; type: string; [key: string]: unknown } }
      | { kind: "native_eof"; sendStartedAtMs: number; sessionEndedAtMs: number; firstAiRowAtMs?: number }
      | { kind: "send_finished"; status: "completed" | "failed"; error?: HHError; throughPosition?: string; retractUserMessage?: true; errorOccurrenceId?: string }
      | (SessionLifecycleOrigin & { kind: "native_process_exited"; processId: number; exitCode: number | null; error: HHError })
      | (SessionLifecycleOrigin & { kind: "send_aborted"; error: HHError })
      | (SessionLifecycleOrigin & { kind: "send_cancel_requested"; cancelId: string; error?: HHError })
      | (SessionLifecycleOrigin & { kind: "send_cancel_failed"; cancelId: string; stage: "submission" | "settlement"; error: HHError })
      | (SessionLifecycleOrigin & { kind: "send_cancel_confirmed"; cancelId: string; stage: "submission" | "settlement"; proof: "native_cancel_receipt" | "no_native_session" })
      | { kind: "workspace_send_failed"; occurrenceId: string; error: HHError }))
  /** Native EOF has already been persisted with the last conversation row. */
  | { type: "send_persisted"; conversationId: string; sendId: string;
      /** Durable SQLite row-position high-water mark from the seal transaction. */
      throughPosition: string; rating?: "like" | "dislike" | null }
  | { type: "image_send_rejected"; conversationId: string; sendId: string; message: string; error: HHError }
  | { type: "activity"; activity: ConversationActivityEvent }
  | { type: "file_undo_result"; conversationId: string; sendId: string; result: FileUndoResult }
  | { type: "file_undo_finished"; conversationId: string; sendId: string }
  | { type: "draft_queue"; conversationId: string; drafts: QueuedUserMessage[] }
  | { type: "draft_confirmed"; conversationId: string; draft: ConfirmedUserMessage;
      /** Present ONLY after native Request inclusion with a correlated confirm ID. */
      inclusion?: { confirmRequestId: string; sendId: string; nativeTurnId: string } }
  | { type: "status"; conversationId: string; text: string }
  | { type: "persistence"; conversationId: string; issue: PersistenceIssue | null }
  | { type: "context_usage"; conversationId: string; usage: ContextUsage }
  | { type: "catalog"; conversations: Conversation[]; repositoryPaths?: string[] }
  | { type: "model_catalog"; models: Model[]; revision: number; modelCatalogToken?: string }
  | { type: "mcp_catalog"; servers: McpServer[]; revision: number }
  /** Complete, persisted appearance snapshot for every renderer. Electron
   * WebContentsViews do not share the Personalization renderer's JS store.
   * The old color-only field remains available during mixed-version restarts. */
  | { type: "ui_preferences_changed"; webKeywordColor: string;
      preferences?: NonNullable<Bootstrap["uiPreferences"]> }
  | { type: "workspace_access_requested"; approval: WorkspaceAccessApproval }
  | { type: "workspace_access_resolved"; conversationId: string; requestId: string }
  | { type: "extension_deploy_requested"; approval: ExtensionDeployApproval }
  | { type: "extension_deploy_resolved"; conversationId: string; requestId: string }
  | { type: "terminal_unsandboxed_requested"; approval: TerminalUnsandboxedApproval }
  | { type: "terminal_unsandboxed_resolved"; conversationId: string; requestId: string }
  | { type: "error"; conversationId?: string; noticeId?: string; error: HHError }

export type Result<T = unknown> = { value: T; error: null } | { value: null; error: HHError }


export type UiEnvelope = { version: 1; id: string; result: Result } | { version: 1; event: HostEvent }

export type DesktopBridge = {
  request(request: DesktopRequest): Promise<Result>
  uploadImage?: (conversationId: string, file: File, onProgress: (loaded: number, total: number) => void) =>
    Promise<ImageAttachment>
  imageUrl?: (conversationId: string, id: string) => string
  subscribe(listener: (event: HostEvent) => void): () => void
  chooseRepository(): Promise<string | null>
  openRepository(path: string): Promise<Result<true>>
  copyText(text: string): Promise<Result<true>>
}
