import type { HHError } from "@hh/error-contract"
/** Host grants named DOM outlets; each embedded plugin owns and disposes its content. */
export type EmbeddedViewContext = { runtimeId: string; slotIds: Record<string, string>; assetBase: string }
export type EmbeddedViewContribution = {
  extensionId: string
  viewIds: string[]
  /** Extension-owned policy for switching to another extension. */
  switchLifecycle?: "retain" | "dispose"
  mount(context: EmbeddedViewContext): () => void
}
export type WorkspaceDescriptor = {
  pluginId: string; runtimeEntry: string; rendererEntry: string
  embeddedScript: string; embeddedStyle: string
}
export type DesktopPanelState = { panel: "closed" | "loading" | "ready"; rail: boolean }
/** Process-neutral wire contract. Neither Host nor UI imports the other peer. */
/** Shared, content-addressed attachment metadata. New attachment types extend
 * this without changing the binary storage or message transport. */
export type AttachmentAsset = { id: string; mime: string; size: number }
/** Wire-compatible with image rows saved before attachment kinds existed.
 * Non-image files are NOT accepted until their own policy is implemented. */
export type ImageAttachment = AttachmentAsset & { kind?: "image" }
export type ChatInput = { type: "send"; id: string; text: string; items: Record<string, unknown>;
  images?: ImageAttachment[]; conversationId?: string }
/** Chat Workspace backend owns draft ordering and status until native request proof. */
export type QueuedUserMessage = ChatInput & { conversationId: string; status: "queued" | "submitting" }
export type FilesystemMode = "workspace_rw_deny" | "workspace_rw_ask" | "workspace_rw_auto" | "workspace_ro_ask"
export const filesystemModes: readonly FilesystemMode[] = [
  "workspace_rw_deny", "workspace_rw_ask", "workspace_rw_auto", "workspace_ro_ask",
]
export type WorkspaceAccessApproval = {
  requestId: string; conversationId: string; sendId: string; toolCallId: string
  path: string; reason?: string
}
/** Agent-originated plugin publication requires an explicit user decision.
 * Install is optional, publication into the Host catalog is always requested.
 */
export type ExtensionDeployApproval = {
  requestId: string; conversationId: string; sendId: string; toolCallId: string
  extensionId: string; install: boolean
}
export type ChatPageRequest = { type: "page"; requestId: number; direction: "older" | "newer" }
export type ChatPageResponse = { requestId: number; hasMore: boolean; hasOlder?: boolean; hasNewer?: boolean }
export type Lifecycle = { status: "running" | "completed" | "failed"; startedAtMs: number; finishedAtMs?: number }
export type ChatRenderItem = { activeSessionId?: string } & (
  | { id?: string; type: "user"; inputId?: string; content: string; images?: ImageAttachment[] }
  | { id?: string; type: "reply"; content: string; streamId?: string; tokenStream?: { ownerId: string; frame: number } }
  | { id?: string; type: "thinking"; content: string; streamId?: string; seconds?: number; lifecycle?: Lifecycle; tokenStream?: { ownerId: string; frame: number } }
  | { id?: string; type: "tool"; name: string; callId?: string; payload: Record<string, unknown>; lifecycle?: Lifecycle })
export type ChatRenderBufferMutation =
  | { type: "append" | "prepend"; items: readonly ChatRenderItem[] }
  | { type: "update"; id: string; item: ChatRenderItem }
  | { type: "trim_start" | "trim_end"; count: number } | { type: "clear" }
export type ChatRenderBufferChange = ChatRenderBufferMutation
  | { type: "append" | "prepend"; items: readonly ChatRenderItem[]; response?: ChatPageResponse }
  | { type: "batch"; mutations: readonly ChatRenderBufferMutation[]; direction?: "older" | "newer"; response?: ChatPageResponse }
  | { type: "error_banner"; item: { type: "error_banner"; summary: string; raw: string; status: "error" | "warning" | "waring" | "success" } }
export type ConversationActivityEvent = {
  conversationId: string; sendId: string; status: "running" | "completed" | "failed"
  /** Session identity, start time and exact initiating User prompt. Present on running sends. */
  startedAtMs?: number; prompt?: string
}
export type ContextUsage = { used: number; limit: number }
/** Outstanding SQLite deliveries. Null means every queued event was acknowledged. */
export type PersistenceIssue = { pending: number; failure: HHError }
export type ModelMenuItem = { model_id: string; name: string; provider: string; context_limit?: number;
  multimodal?: string[] }

export const HOST_ADDRESS = "desktop.host.requests"
export const UI_ADDRESS = "desktop.ui.events"
export type Conversation = { id: string; repositoryPath: string; title: string }
/** A destination inside the Desktop app, not a browser URL or an agent turn. */
export type DesktopNavigationLocation = { view: "home" | "mcp"; conversationId: string }
export type Model = ModelMenuItem & { reasoning_efforts: string[]; reasoning_effort?: string }
/** Data-only extension request, authorized and forwarded by Desktop Host. */
export type ExtensionModelRegistration = {
  model_id: string; name: string; active_endpoint: string; credential_id: string
  context_limit: number; compact_threshold: number
  include_thinking_in_history: boolean; reasoning_efforts: string[]
  reasoning_effort?: string; multimodal?: string[]
}
export type ActiveModelSelection = { model_id: string; reasoning_effort?: string }
export type McpServer = { id: string; name: string; description?: string; connected: boolean }
export type McpCatalog = { revision: number; servers: McpServer[] }
export type McpCreate = { name: string; description: string;
  connection: { kind: "server_url"; url: string }
    | { kind: "tunnel"; tunnelId: string; endpointUrlTemplate: string }
    | { kind: "stdio"; command: string; args: string[]; cwd?: string; env?: Record<string, string> };
  authentication: "none";
  protocolVersion: "2025-11-25" | "2026-07-28" }
export type Access = { id: string; filesystem_access: "read_write"; network_access: "none" | "internet_client" }
export type Bootstrap = { conversations: Conversation[]; models: Model[]; accessOptions: Access[];
  selectedId: string; activeModelId: string; activeSends: ConversationActivityEvent[];
  pendingWorkspaceAccess: WorkspaceAccessApproval[];
  pendingExtensionDeploy?: ExtensionDeployApproval[];
  persistenceIssues?: { conversationId: string; issue: PersistenceIssue }[];
  modelCatalogToken?: string; modelCatalogRevision?: number }
/** Only the first bootstrap of a catalog version carries models. Later UI
 * mounts reuse their RAM snapshot by presenting the exact opaque token. */
export type BootstrapWire = Omit<Bootstrap, "models"> & {
  models?: Model[]; modelCatalogToken?: string; modelCatalogRevision?: number
}
/** A bounded authoritative catch-up after SSE/window suspension. It never
 * changes the selected conversation or the viewer's history-page cursor. */
export type DesktopResync = { conversationId: string; viewId: string; atTail: boolean;
  rows: ChatRenderItem[]; activities: ConversationActivityEvent[]; status: string;
  conversations: Conversation[]; usage?: ContextUsage; persistenceIssue?: PersistenceIssue | null }
export type DesktopRequest =
  | { method: "bootstrap"; knownModelCatalogToken?: string }
  | { method: "shutdown" }
  | { method: "models_reserve"; namespaces: { extensionId: string; prefixes: string[] }[];
    hostAuthorization?: string }
  | { method: "models_register"; extensionId: string; models: ExtensionModelRegistration[];
    /** Host-declared namespace for a newly published extension. Atomically claimed with models. */
    prefixes?: string[]; hostAuthorization?: string }
  | { method: "models_unregister"; extensionId: string; hostAuthorization?: string }
  | { method: "models_refresh"; hostAuthorization?: string }
  | { method: "mcp_list" }
  | { method: "mcp_create"; server: McpCreate }
  | { method: "mcp_connect"; mcpId: string; connected: boolean }
  /** Native Host requests trusted active repository metadata for a panel mount. */
  | { method: "panel_context"; conversationId: string }
  | { method: "open"; conversationId: string; viewId: string }
  | { method: "resync"; conversationId: string; viewId: string }
  | { method: "set_model"; conversationId: string; selection: ActiveModelSelection }
  | { method: "get_access"; conversationId: string }
  | { method: "set_access"; conversationId: string; access: string }
  | { method: "get_filesystem_mode"; conversationId: string }
  | { method: "set_filesystem_mode"; conversationId: string; mode: FilesystemMode }
  | { method: "get_host_loopback"; conversationId: string }
  | { method: "set_host_loopback"; conversationId: string; enabled: boolean }
  | { method: "workspace_access_pending" }
  | { method: "workspace_access_decision"; conversationId: string; requestId: string; allow: boolean }
  | { method: "extension_deploy_pending" }
  | { method: "extension_deploy_decision"; conversationId: string; requestId: string; allow: boolean }
  | { method: "create"; repositoryPath: string }
  /** Update the durable display title without changing conversation history. */
  | { method: "rename_conversation"; conversationId: string; title: string }
  /** Permanently remove one idle conversation; never remove its workspace. */
  | { method: "delete_conversation"; conversationId: string }
  | { method: "send"; input: ChatInput }
  | { method: "queue_draft"; input: ChatInput }
  | { method: "draft_queue_list"; conversationId: string }
  | { method: "remove_draft" | "confirm_draft"; conversationId: string; draftId: string }
  | { method: "cancel"; conversationId: string }
  | { method: "page"; conversationId: string; viewId: string; page: ChatPageRequest }
export type HostEvent =
  /** Renderer-local notice emitted only when EventSource reconnects. */
  | { type: "resync_required" }
  | { type: "render"; conversationId: string; viewId: string; change: ChatRenderBufferChange }
  | { type: "image_send_rejected"; conversationId: string; sendId: string; message: string }
  | { type: "activity"; activity: ConversationActivityEvent }
  | { type: "draft_queue"; conversationId: string; drafts: QueuedUserMessage[] }
  | { type: "status"; conversationId: string; text: string }
  | { type: "persistence"; conversationId: string; issue: PersistenceIssue | null }
  | { type: "context_usage"; conversationId: string; usage: ContextUsage }
  | { type: "catalog"; conversations: Conversation[] }
  | { type: "model_catalog"; models: Model[]; revision: number; modelCatalogToken?: string }
  | { type: "mcp_catalog"; servers: McpServer[]; revision: number }
  | { type: "workspace_access_requested"; approval: WorkspaceAccessApproval }
  | { type: "workspace_access_resolved"; conversationId: string; requestId: string }
  | { type: "extension_deploy_requested"; approval: ExtensionDeployApproval }
  | { type: "extension_deploy_resolved"; conversationId: string; requestId: string }
  | { type: "error"; conversationId?: string; error: HHError }
export type Result<T = unknown> = { value: T; error: null } | { value: null; error: HHError }
export type RequestEnvelope = { version: 1; id: string; request: DesktopRequest }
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
export function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
export function error(operation: string, message: string, data: unknown[] = []): HHError {
  return { source: "desktop", operation, type: "protocol_error", message, data, causes: [] }
}
export function isRequest(value: unknown): value is DesktopRequest {
  if (!object(value)) return false
  if (value.method === "bootstrap") return value.knownModelCatalogToken === undefined
    || typeof value.knownModelCatalogToken === "string" && /^[a-f0-9-]{36}$/.test(value.knownModelCatalogToken)
  if (value.method === "shutdown") return true
  if (value.method === "models_reserve") return typeof value.hostAuthorization === "string"
    && /^[a-f0-9-]{72}$/.test(value.hostAuthorization)
    && Array.isArray(value.namespaces) && value.namespaces.length <= 128
    && value.namespaces.every((namespace: unknown) => object(namespace)
      && typeof namespace.extensionId === "string" && Array.isArray(namespace.prefixes)
      && namespace.prefixes.every((prefix: unknown) => typeof prefix === "string"))
  if (value.method === "models_refresh") return typeof value.hostAuthorization === "string"
    && /^[a-f0-9-]{72}$/.test(value.hostAuthorization)
  if (value.method === "models_unregister") return typeof value.extensionId === "string"
    && /^[a-z][a-z0-9-]{0,79}$/.test(value.extensionId)
    && typeof value.hostAuthorization === "string" && /^[a-f0-9-]{72}$/.test(value.hostAuthorization)
  if (value.method === "models_register") return typeof value.extensionId === "string"
    && /^[a-z][a-z0-9-]{0,79}$/.test(value.extensionId)
    && typeof value.hostAuthorization === "string" && /^[a-f0-9-]{72}$/.test(value.hostAuthorization)
    && (value.prefixes === undefined || Array.isArray(value.prefixes) && value.prefixes.length > 0
      && value.prefixes.length <= 16 && value.prefixes.every((prefix: unknown) =>
        typeof prefix === "string" && /^[a-z0-9-]+\/$/.test(prefix)))
    && Array.isArray(value.models) && value.models.length > 0 && value.models.length <= 32
    && value.models.every((entry: unknown) => object(entry)
      && typeof entry.model_id === "string" && typeof entry.name === "string"
      && typeof entry.active_endpoint === "string" && typeof entry.credential_id === "string"
      && Number.isSafeInteger(entry.context_limit) && Number.isSafeInteger(entry.compact_threshold)
      && typeof entry.include_thinking_in_history === "boolean"
      && Array.isArray(entry.reasoning_efforts)
      && entry.reasoning_efforts.every((effort: unknown) => typeof effort === "string")
      && (entry.reasoning_effort === undefined || typeof entry.reasoning_effort === "string")
      && (entry.multimodal === undefined || Array.isArray(entry.multimodal)
        && entry.multimodal.every((mode: unknown) => typeof mode === "string")))
  if (value.method === "mcp_list") return true
  if (value.method === "workspace_access_pending") return true
  if (value.method === "workspace_access_decision") return typeof value.conversationId === "string"
    && !!value.conversationId && typeof value.requestId === "string" && !!value.requestId
    && typeof value.allow === "boolean"
  if (value.method === "extension_deploy_pending") return true
  if (value.method === "extension_deploy_decision") return typeof value.conversationId === "string"
    && !!value.conversationId && typeof value.requestId === "string" && !!value.requestId
    && typeof value.allow === "boolean"
  if (value.method === "panel_context") return typeof value.conversationId === "string" && !!value.conversationId
  if (value.method === "mcp_connect") return typeof value.mcpId === "string" && !!value.mcpId
    && typeof value.connected === "boolean"
  if (value.method === "mcp_create") {
    const server = value.server
    return object(server) && typeof server.name === "string" && !!server.name.trim()
      && server.name.length <= 120 && typeof server.description === "string"
      && server.authentication === "none" && object(server.connection)
      && ((server.connection.kind === "server_url")
        && typeof server.connection.url === "string" && !!server.connection.url.trim()
        && server.connection.command === undefined && server.connection.args === undefined
        && server.connection.tunnelId === undefined && server.connection.endpointUrlTemplate === undefined
        || server.connection.kind === "tunnel"
        && typeof server.connection.tunnelId === "string"
        && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,159}$/.test(server.connection.tunnelId)
        && typeof server.connection.endpointUrlTemplate === "string"
        && /^https:\/\/[^\s?#@]+\/[^{]*\{tunnel_id\}[^{}]*$/.test(server.connection.endpointUrlTemplate)
        && server.connection.endpointUrlTemplate.indexOf("{tunnel_id}") === server.connection.endpointUrlTemplate.lastIndexOf("{tunnel_id}")
        && server.connection.url === undefined && server.connection.command === undefined
        && server.connection.args === undefined
        || server.connection.kind === "stdio"
        && typeof server.connection.command === "string" && !!server.connection.command.trim()
        && !server.connection.command.includes("\0") && server.connection.url === undefined
        && server.connection.tunnelId === undefined && server.connection.endpointUrlTemplate === undefined
        && Array.isArray(server.connection.args)
        && server.connection.args.every((arg: unknown) => typeof arg === "string" && !arg.includes("\0"))
        && (server.connection.cwd === undefined || typeof server.connection.cwd === "string"
          && !!server.connection.cwd.trim() && !server.connection.cwd.includes("\0"))
        && (server.connection.env === undefined || object(server.connection.env)
          && Object.entries(server.connection.env).every(([key, value]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)
            && !["__proto__", "constructor", "prototype"].includes(key) && typeof value === "string" && !value.includes("\0"))))
      && (server.protocolVersion === "2025-11-25" || server.protocolVersion === "2026-07-28")
  }
  if (value.method === "create") return typeof value.repositoryPath === "string" && !!value.repositoryPath
  if (value.method === "rename_conversation") return typeof value.conversationId === "string"
    && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(value.conversationId)
    && typeof value.title === "string" && !!value.title.trim() && value.title.length <= 100
    && !value.title.includes("\0")
  if (value.method === "delete_conversation") return typeof value.conversationId === "string"
    && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(value.conversationId)
  if (value.method === "cancel") return typeof value.conversationId === "string" && !!value.conversationId
  if (value.method === "draft_queue_list") return typeof value.conversationId === "string" && !!value.conversationId
  if (value.method === "remove_draft" || value.method === "confirm_draft")
    return typeof value.conversationId === "string" && !!value.conversationId
      && typeof value.draftId === "string" && !!value.draftId
  if (value.method === "set_model") return typeof value.conversationId === "string" && !!value.conversationId
    && object(value.selection) && typeof value.selection.model_id === "string" && !!value.selection.model_id
    && (value.selection.reasoning_effort === undefined || typeof value.selection.reasoning_effort === "string")
  if (value.method === "get_access") return typeof value.conversationId === "string" && !!value.conversationId
  if (value.method === "set_access") return typeof value.conversationId === "string" && !!value.conversationId
    && typeof value.access === "string" && !!value.access
  if (value.method === "get_filesystem_mode") return typeof value.conversationId === "string" && !!value.conversationId
  if (value.method === "set_filesystem_mode") return typeof value.conversationId === "string" && !!value.conversationId
    && typeof value.mode === "string" && (filesystemModes as readonly string[]).includes(value.mode)
  if (value.method === "get_host_loopback") return typeof value.conversationId === "string" && !!value.conversationId
  if (value.method === "set_host_loopback") return typeof value.conversationId === "string" && !!value.conversationId
    && typeof value.enabled === "boolean"
  if (value.method === "send" || value.method === "queue_draft") {
    const input = value.input
    return object(input) && input.type === "send" && typeof input.id === "string" && !!input.id
      && typeof input.conversationId === "string" && !!input.conversationId
      && typeof input.text === "string" && (!!input.text.trim()
        || Array.isArray(input.images) && input.images.length > 0) && object(input.items)
      && (input.images === undefined || Array.isArray(input.images) && input.images.length <= 10
        && input.images.every((item: unknown) => object(item)
          && typeof item.id === "string" && /^[0-9a-f]{64}$/.test(item.id)
          && typeof item.mime === "string" && /^image\/(png|jpeg|webp|gif)$/.test(item.mime)
          && (item.kind === undefined || item.kind === "image")
          && Number.isSafeInteger(item.size) && (item.size as number) > 0))
      && typeof input.items.model_id === "string" && typeof input.items.access === "string"
      && (input.items.filesystem_mode === undefined || typeof input.items.filesystem_mode === "string"
        && (filesystemModes as readonly string[]).includes(input.items.filesystem_mode))
      && (input.items.host_loopback === undefined || typeof input.items.host_loopback === "boolean")
  }
  if (typeof value.conversationId !== "string" || !value.conversationId) return false
  if (typeof value.viewId !== "string" || !value.viewId) return false
  if (value.method === "open" || value.method === "resync") return true
  return value.method === "page" && object(value.page) && value.page.type === "page"
    && typeof value.page.requestId === "number" && Number.isSafeInteger(value.page.requestId)
    && (value.page.direction === "older" || value.page.direction === "newer")
}
/** Trusted producer still crosses a process boundary; reject malformed row envelopes. */
export function isRenderItem(value: unknown): value is ChatRenderItem {
  if (!object(value) || typeof value.id !== "string" || !value.id) return false
  return value.type === "tool" ? typeof value.name === "string" && object(value.payload)
    : (value.type === "user" || value.type === "reply" || value.type === "thinking") && typeof value.content === "string"
}
export function encodeWire(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value, (_key, entry: unknown) =>
    typeof entry === "bigint" ? String(entry)
      : entry instanceof Uint8Array ? { $bytes: Array.from(entry) } : entry))
}
export function decodeWire(bytes: Uint8Array): unknown {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  return JSON.parse(text, (_key, entry: unknown) => {
    if (object(entry) && Object.keys(entry).length === 1 && Array.isArray(entry.$bytes)
      && entry.$bytes.every((n: unknown) => typeof n === "number" && Number.isInteger(n) && n >= 0 && n < 256))
      return Uint8Array.from(entry.$bytes)
    return entry
  })
}
