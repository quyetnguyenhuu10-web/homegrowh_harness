export { isChatUIProps, isChatUIAction } from "./chat_ui.js";
import type { ProtocolError as HHError, ChatRenderItem, McpMention, FilesystemMode, DesktopRequest, TextAppearance } from "./protocol.contract.js";

/** Host grants named DOM outlets; each embedded plugin owns and disposes its content. */
/** Declarative extension.toml contribution. Activation always reuses its existing panel. */
export type { OverviewContribution } from "./protocol.contract.js";
export type { OverviewSummary } from "./protocol.contract.js";
export type { VendorConversationAPI, VendorConversationWorkspacePort, VendorConversationSurface } from "./protocol.contract.js";
export { createVendorConversationTabTitle } from "./vendor_title.js";
export type { HostPage, HostPageCommand, HostPagePort } from "./protocol.contract.js";
export type { EmbeddedViewContext } from "./protocol.contract.js";
/** The Host sends locale to the plugin's registered language API. Content,
 * formatting, and translation dictionaries remain entirely plugin-owned. */
export type { DisplayLanguage } from "./protocol.contract.js";
export type { EmbeddedViewContribution } from "./protocol.contract.js";
export type { WorkspaceDescriptor } from "./protocol.contract.js";
export type { DesktopPanelState } from "./protocol.contract.js";
/** Process-neutral wire contract. Neither Host nor UI imports the other peer. */
/** Shared, content-addressed attachment metadata. New attachment types extend
 * this without changing the binary storage or message transport. */
export type { AttachmentAsset } from "./protocol.contract.js";
/** Wire-compatible with image rows saved before attachment kinds existed.
 * Non-image files are NOT accepted until their own policy is implemented. */
export type { ImageAttachment } from "./protocol.contract.js";
export type { McpMention } from "./protocol.contract.js";
export type { ChatInput } from "./protocol.contract.js";
/** Intervention targets an already-running native Session. It is NOT an
 * initial Send and carries no model, permission, history or attachment config. */
export type { InterventionInput } from "./protocol.contract.js";
/** Chat Workspace owns a non-durable queue until native Request proof. */
export type { QueuedUserMessage } from "./protocol.contract.js";
/** Only native Request inclusion proof can produce this confirmation. */
export type { ConfirmedUserMessage } from "./protocol.contract.js";
export type { FilesystemMode } from "./protocol.contract.js";
export const filesystemModes: readonly FilesystemMode[] = [
  "workspace_rw_deny", "workspace_rw_ask", "workspace_rw_auto", "workspace_ro_ask",
]
export type { WorkspaceAccessApproval } from "./protocol.contract.js";
/** Agent-originated plugin publication requires an explicit user decision.
 * Install is optional, publication into the Host catalog is always requested.
 */
export type { ExtensionDeployApproval } from "./protocol.contract.js";
export type { TerminalUnsandboxedApproval } from "./protocol.contract.js";
export type { ChatPageRequest } from "./protocol.contract.js";
export type { ChatPageResponse } from "./protocol.contract.js";
export type { Lifecycle } from "./protocol.contract.js";
export type { FileUndoResult } from "./protocol.contract.js";
export type { FileUndoAttempt } from "./protocol.contract.js";
export type { FileChange } from "./protocol.contract.js";
export type { FileChangesRow } from "./protocol.contract.js";
export type { ChatRenderItem } from "./protocol.contract.js";
export type { ChatRenderBufferMutation } from "./protocol.contract.js";
export type { ChatRenderBufferChange } from "./protocol.contract.js";
export type { ConversationActivityEvent } from "./protocol.contract.js";
export type { ContextUsage } from "./protocol.contract.js";
/** Outstanding SQLite deliveries. Null means every queued event was acknowledged. */
export type { PersistenceIssue } from "./protocol.contract.js";
export type { ModelMenuItem } from "./protocol.contract.js";

export const HOST_ADDRESS = "desktop.host.requests"
export const UI_ADDRESS = "desktop.ui.events"
export type { Conversation } from "./protocol.contract.js";
/** A destination inside the Desktop app, not a browser URL or an agent turn. */
export type { DesktopNavigationLocation } from "./protocol.contract.js";
export type { Model } from "./protocol.contract.js";
/** Data-only extension request, authorized and forwarded by Desktop Host. */
export type { ExtensionModelRegistration } from "./protocol.contract.js";
export type { ActiveModelSelection } from "./protocol.contract.js";
export type { McpServer } from "./protocol.contract.js";
export type { McpCatalog } from "./protocol.contract.js";
export type { McpCreate } from "./protocol.contract.js";
export type { Access } from "./protocol.contract.js";
export type { Bootstrap } from "./protocol.contract.js";
/** Only the first bootstrap of a catalog version carries models. Later UI
 * mounts reuse their RAM snapshot by presenting the exact opaque token. */
export type { BootstrapWire } from "./protocol.contract.js";
/** A bounded authoritative catch-up after SSE/window suspension. It never
 * changes the selected conversation or the viewer's history-page cursor. */
export type { DesktopResync } from "./protocol.contract.js";
export type { DesktopRequest } from "./protocol.contract.js";
export type { HostEvent } from "./protocol.contract.js";
export type { Result } from "./protocol.contract.js";
export type { RequestEnvelope } from "./protocol.contract.js";
export type { UiEnvelope } from "./protocol.contract.js";
export type { DesktopBridge } from "./protocol.contract.js";
export function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
export function error(operation: string, message: string, data: unknown[] = []): HHError {
  return { source: "desktop", operation, type: "protocol_error", message, data, causes: [] }
}
export type { TextAppearance, CustomFont } from "./protocol.contract.js";
/** Validate the complete optional override without coercion or partial records. */
export function isTextAppearance(value: unknown): value is TextAppearance {
  return object(value) && ["ai", "user", "tool", "repository", "conversation"].every(key => {
    const entry = value[key]
    return object(entry) && typeof entry.fontFamily === "string" && entry.fontFamily.length <= 160
      && ![...entry.fontFamily].some(char => {
        const unit = char.charCodeAt(0)
        return unit <= 31 || unit >= 127 && unit <= 159 || ";{}<>\\()".includes(char)
      })
      && typeof entry.color === "string" && (entry.color === "" || /^#[a-fA-F0-9]{6}$/.test(entry.color))
  })
}
/** Native confirm correlation IDs are exact UTF-8 identities, never coerced. */
export function isConfirmDraftRequestId(value: unknown): value is string {
  if (typeof value !== "string" || !value.length || value.length > 256
    || new TextEncoder().encode(value).length > 256) return false
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index)
    if (unit <= 31 || unit >= 127 && unit <= 159) return false
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(++index)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return false
  }
  return true
}
export function isRequest(value: unknown): value is DesktopRequest {
  if (!object(value)) return false
  if (value.method === "bootstrap") return value.knownModelCatalogToken === undefined
    || typeof value.knownModelCatalogToken === "string" && /^[a-f0-9-]{36}$/.test(value.knownModelCatalogToken)
  if (value.method === "shutdown") return true
  if (value.method === "vendor_conversation") return typeof value.extensionId === "string"
    && /^[a-z][a-z0-9-]{0,79}$/.test(value.extensionId)
    && (value.action === "authorize" || value.action === "title"
      ? typeof value.conversationId === "string"
        && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(value.conversationId)
      : value.action === "repositories" ? true
      : value.action === "query" ? value.repositoryPath === undefined || typeof value.repositoryPath === "string" && !!value.repositoryPath
      : ["create", "list"].includes(String(value.action)) && typeof value.repositoryPath === "string" && !!value.repositoryPath)
  if (value.method === "get_ui_preferences") return true
  if (value.method === "set_ui_preferences") return object(value.preferences)
    && (value.preferences.locale === "vi" || value.preferences.locale === "en")
    && typeof value.preferences.showTodoList === "boolean"
    && (value.preferences.showThinking === undefined || typeof value.preferences.showThinking === "boolean")
    && (value.preferences.textAppearance === undefined || isTextAppearance(value.preferences.textAppearance))
    && typeof value.preferences.userBubbleColor === "string"
    && /^#[a-fA-F0-9]{6}$/.test(value.preferences.userBubbleColor)
    && (value.preferences.webKeywordColor === undefined || value.preferences.webKeywordColor === ""
      || typeof value.preferences.webKeywordColor === "string"
        && /^#[a-fA-F0-9]{6}$/.test(value.preferences.webKeywordColor))
    && (value.preferences.maxRequestRetries === undefined
      || Number.isInteger(value.preferences.maxRequestRetries)
        && Number(value.preferences.maxRequestRetries) >= 0 && Number(value.preferences.maxRequestRetries) <= 5)
  if (value.method === "models_reserve") return Array.isArray(value.namespaces) && value.namespaces.length <= 128
    && value.namespaces.every((namespace: unknown) => object(namespace)
      && typeof namespace.extensionId === "string" && Array.isArray(namespace.prefixes)
      && namespace.prefixes.every((prefix: unknown) => typeof prefix === "string"))
  if (value.method === "models_refresh") return true
  if (value.method === "models_unregister") return typeof value.extensionId === "string"
    && /^[a-z][a-z0-9-]{0,79}$/.test(value.extensionId)
  if (value.method === "models_register") return typeof value.extensionId === "string"
    && /^[a-z][a-z0-9-]{0,79}$/.test(value.extensionId)
    && (value.prefixes === undefined || Array.isArray(value.prefixes) && value.prefixes.length > 0
      && value.prefixes.length <= 16 && value.prefixes.every((prefix: unknown) =>
        typeof prefix === "string" && /^[a-z0-9-]+\/$/.test(prefix)))
    && Array.isArray(value.models) && value.models.length > 0 && value.models.length <= 32
    && value.models.every((entry: unknown) => object(entry)
      && typeof entry.model_id === "string" && typeof entry.name === "string"
      && typeof entry.active_endpoint === "string" && typeof entry.credential_id === "string"
      && typeof entry.provider_id === "string" && !!entry.provider_id
      && typeof entry.protocol_id === "string" && !!entry.protocol_id
      && entry.transport_id === "http_sse"
      && Number.isSafeInteger(entry.context_limit) && Number.isSafeInteger(entry.compact_threshold)
      && typeof entry.include_thinking_in_history === "boolean"
      && (entry.transcript === undefined || typeof entry.transcript === "boolean")
      && Array.isArray(entry.reasoning_efforts)
      && entry.reasoning_efforts.every((effort: unknown) => typeof effort === "string")
      && (entry.reasoning_effort === undefined || typeof entry.reasoning_effort === "string")
      && (entry.multimodal === undefined || Array.isArray(entry.multimodal)
        && entry.multimodal.every((mode: unknown) => typeof mode === "string")))
  if (value.method === "activity_snapshot") return true
  if (value.method === "mcp_list") return true
  if (value.method === "workspace_access_pending") return true
  if (value.method === "workspace_access_decision") return typeof value.conversationId === "string"
    && !!value.conversationId && typeof value.requestId === "string" && !!value.requestId
    && typeof value.allow === "boolean"
  if (value.method === "extension_deploy_pending") return true
  if (value.method === "extension_deploy_decision") return typeof value.conversationId === "string"
    && !!value.conversationId && typeof value.requestId === "string" && !!value.requestId
    && typeof value.allow === "boolean"
  if (value.method === "terminal_unsandboxed_pending") return true
  if (value.method === "terminal_unsandboxed_decision") return typeof value.conversationId === "string"
    && !!value.conversationId && typeof value.requestId === "string" && !!value.requestId
    && typeof value.allow === "boolean"
  if (value.method === "panel_context") return typeof value.conversationId === "string" && !!value.conversationId
  if (value.method === "list_directory")
    return typeof value.conversationId === "string"
      && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(value.conversationId)
      && typeof value.path === "string" && !!value.path
      && value.path.length <= 32767 && !value.path.includes("\0")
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
          && Object.entries(server.connection.env).every(([key, envValue]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)
            && !["__proto__", "constructor", "prototype"].includes(key) && typeof envValue === "string" && !envValue.includes("\0"))))
      && (server.protocolVersion === "2025-11-25" || server.protocolVersion === "2026-07-28")
  }
  if (value.method === "create")
    return typeof value.repositoryPath === "string" && !!value.repositoryPath
      && (value.intentId === undefined || typeof value.intentId === "string" && !!value.intentId)
      && (value.select === undefined || typeof value.select === "boolean")
  if (value.method === "remember_repository")
    return typeof value.repositoryPath === "string" && !!value.repositoryPath
      && (value.selectNewChat === undefined || typeof value.selectNewChat === "boolean")
  if (value.method === "tool_dispatch_next") return Object.keys(value).length === 1
  if (value.method === "tool_dispatch_started") return Object.keys(value).length === 3
    && typeof value.id === "string" && /^[a-f0-9-]{36}$/.test(value.id)
    && object(value.result) && Object.keys(value.result).length === 2
    && (value.result.value === true && value.result.error === null
      || value.result.value === null && object(value.result.error)
        && typeof value.result.error.source === "string"
        && typeof value.result.error.operation === "string"
        && typeof value.result.error.type === "string"
        && typeof value.result.error.message === "string"
        && Array.isArray(value.result.error.data) && Array.isArray(value.result.error.causes))
  if (value.method === "tool_dispatch_result") return Object.keys(value).length === 3
    && typeof value.id === "string" && /^[a-f0-9-]{36}$/.test(value.id)
    && object(value.result) && Object.keys(value.result).length === 2
    && (value.result.error === null && object(value.result.value)
      && object(value.result.value.tool_call) && object(value.result.value.result_message)
      || value.result.value === null && object(value.result.error)
        && typeof value.result.error.source === "string"
        && typeof value.result.error.operation === "string"
        && typeof value.result.error.type === "string"
        && typeof value.result.error.message === "string"
        && Array.isArray(value.result.error.data) && Array.isArray(value.result.error.causes))
  if (value.method === "tool_dispatch_event") return Object.keys(value).length === 3
    && typeof value.id === "string" && /^[a-f0-9-]{36}$/.test(value.id)
    && object(value.event) && typeof value.event.package === "string"
    && typeof value.event.type === "string"
    && ["trace", "debug", "info", "warning", "error", "critical"].includes(String(value.event.level))
    && Array.isArray(value.event.references) && value.event.references.length <= 128
    && value.event.references.every((item: unknown) => object(item)
      && typeof item.type === "string" && typeof item.value === "string")
    && Object.hasOwn(value.event, "data")
  if (value.method === "rename_conversation") return typeof value.conversationId === "string"
    && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(value.conversationId)
    && typeof value.title === "string" && !!value.title.trim() && value.title.length <= 100
    && !value.title.includes("\0")
  if (value.method === "delete_conversation" || value.method === "get_conversation_database_path")
    return typeof value.conversationId === "string"
    && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(value.conversationId)
  if (value.method === "pause" || value.method === "resume") return typeof value.conversationId === "string"
    && !!value.conversationId && typeof value.sendId === "string" && !!value.sendId
  if (value.method === "terminal_finish_early") return typeof value.conversationId === "string"
    && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(value.conversationId)
    && typeof value.sendId === "string" && /^[a-zA-Z0-9_-]{1,160}$/.test(value.sendId)
    && typeof value.toolCallId === "string" && value.toolCallId.length > 0 && value.toolCallId.length <= 256
    && !value.toolCallId.includes("\0")
    && typeof value.terminalId === "string" && /^term-[a-zA-Z0-9_-]+$/.test(value.terminalId)
    && (value.message === undefined || typeof value.message === "string"
      && value.message.length <= 4096 && !value.message.includes("\0"))
  if (value.method === "cancel") return typeof value.conversationId === "string" && !!value.conversationId
  if (value.method === "undo_files") return typeof value.conversationId === "string" && !!value.conversationId
    && typeof value.sendId === "string" && /^[a-zA-Z0-9_-]{1,160}$/.test(value.sendId)
  if (value.method === "copy_session_raw" || value.method === "rate_session")
    return typeof value.conversationId === "string"
      && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(value.conversationId)
      && typeof value.sendId === "string" && /^[a-zA-Z0-9_-]{1,160}$/.test(value.sendId)
      && (value.method === "copy_session_raw"
        ? value.method === "copy_session_raw" && (value.cursor === undefined || typeof value.cursor === "string"
            && value.cursor.length <= 512 && !value.cursor.includes("\0"))
          : value.rating === "like" || value.rating === "dislike" || value.rating === null)
  if (value.method === "draft_queue_list") return typeof value.conversationId === "string" && !!value.conversationId
  if (value.method === "confirm_draft")
    return Object.keys(value).length === (Object.hasOwn(value, "requestId") ? 4 : 3)
      && Object.keys(value).every(key => ["method", "conversationId", "draftId", "requestId"].includes(key))
      && typeof value.conversationId === "string" && !!value.conversationId
      && typeof value.draftId === "string" && !!value.draftId
      && (!Object.hasOwn(value, "requestId") || isConfirmDraftRequestId(value.requestId))
  if (value.method === "remove_draft")
    return typeof value.conversationId === "string" && !!value.conversationId
      && typeof value.draftId === "string" && !!value.draftId
  if (value.method === "edit_draft")
    return typeof value.conversationId === "string" && !!value.conversationId
      && typeof value.draftId === "string" && !!value.draftId
      && typeof value.text === "string" && !!value.text.trim()
      && new TextEncoder().encode(value.text).length <= 65536 && !value.text.includes("\0")
  if (value.method === "set_collapsed_repositories") return Array.isArray(value.paths)
    && value.paths.length <= 512 && value.paths.every((path: unknown) => typeof path === "string" && path.length > 0 && path.length <= 4096)
  if (value.method === "get_access") return typeof value.conversationId === "string" && !!value.conversationId
  if (value.method === "set_access") return typeof value.conversationId === "string" && !!value.conversationId
    && typeof value.access === "string" && !!value.access
  if (value.method === "set_permission") return typeof value.conversationId === "string" && !!value.conversationId
    && (value.field === "access" ? typeof value.value === "string" && !!value.value
      : value.field === "filesystem_mode" ? typeof value.value === "string"
        && (filesystemModes as readonly string[]).includes(value.value)
      : value.field === "host_loopback" && typeof value.value === "boolean")
  if (value.method === "get_filesystem_mode") return typeof value.conversationId === "string" && !!value.conversationId
  if (value.method === "set_filesystem_mode") return typeof value.conversationId === "string" && !!value.conversationId
    && typeof value.mode === "string" && (filesystemModes as readonly string[]).includes(value.mode)
  if (value.method === "get_read_only_folders") return typeof value.conversationId === "string" && !!value.conversationId
  if (value.method === "set_read_only_folders") return typeof value.conversationId === "string" && !!value.conversationId
    && Array.isArray(value.paths) && value.paths.length <= 256
    && value.paths.every((path: unknown) => typeof path === "string" && !!path.trim() && !path.includes("\0"))
  if (value.method === "get_host_loopback") return typeof value.conversationId === "string" && !!value.conversationId
  if (value.method === "set_host_loopback") return typeof value.conversationId === "string" && !!value.conversationId
    && typeof value.enabled === "boolean"
  if (value.method === "queue_draft") {
    const input = value.input
    return object(input) && typeof input.id === "string" && !!input.id
      && typeof input.conversationId === "string" && !!input.conversationId
      && typeof input.text === "string" && !!input.text.trim()
      && input.items === undefined && input.images === undefined && input.type === undefined
  }
  if (value.method === "send") {
    const input = value.input
    return object(input) && input.type === "send" && typeof input.id === "string" && !!input.id
      && typeof input.conversationId === "string" && !!input.conversationId
      && typeof input.text === "string" && (!!input.text.trim()
        || Array.isArray(input.images) && input.images.length > 0
        || Array.isArray(input.mcpMentions) && input.mcpMentions.length > 0) && object(input.items)
      && (input.mcpMentions === undefined || Array.isArray(input.mcpMentions)
        && input.mcpMentions.length <= 16 && input.mcpMentions.every((item: unknown) => object(item)
          && typeof item.serverId === "string" && !!item.serverId.trim() && item.serverId.length <= 256
          && typeof item.name === "string" && !!item.name.trim() && item.name.length <= 256)
        && new Set(input.mcpMentions.map((item: McpMention) => item.serverId)).size === input.mcpMentions.length)
      && (input.images === undefined || Array.isArray(input.images) && input.images.length <= 10
        && input.images.every((item: unknown) => object(item)
          && typeof item.id === "string" && /^[0-9a-f]{64}$/.test(item.id)
          && typeof item.mime === "string" && /^image\/(png|jpeg|webp|gif)$/.test(item.mime)
          && (item.kind === undefined || item.kind === "image")
          && Number.isSafeInteger(item.size) && (item.size as number) > 0))
      && typeof input.items.model_id === "string" && !!input.items.model_id
      && (input.items.reasoning_effort === undefined || typeof input.items.reasoning_effort === "string")
      && Object.keys(input.items).every(key => key === "model_id" || key === "reasoning_effort")
  }
  if (value.method === "composer_snapshot") {
    const items = value.items
    return typeof value.conversationId === "string" && !!value.conversationId
      && typeof value.viewId === "string" && !!value.viewId
      && object(items) && typeof items.model_id === "string" && !!items.model_id
      && (items.reasoning_effort === undefined || typeof items.reasoning_effort === "string")
      && Object.keys(items).every(key => key === "model_id" || key === "reasoning_effort")
  }
  if (typeof value.conversationId !== "string" || !value.conversationId) return false
  if (typeof value.viewId !== "string" || !value.viewId) return false
  if (value.method === "open") return value.secondary === undefined || typeof value.secondary === "boolean"
  if (value.method === "resync" || value.method === "release_view") return true
  return value.method === "page" && object(value.page) && value.page.type === "page"
    && typeof value.page.requestId === "number" && Number.isSafeInteger(value.page.requestId)
    && (value.page.direction === "older" || value.page.direction === "newer")
}
/** Trusted producer still crosses a process boundary; reject malformed row envelopes. */
export function isRenderItem(value: unknown): value is ChatRenderItem {
  if (!object(value) || typeof value.id !== "string" || !value.id) return false
  if (value.type === "error") return typeof value.sendId === "string" && !!value.sendId
    && structuredRowError(value.error)
  if (value.type === "session_duration") return typeof value.sendId === "string" && !!value.sendId
    && typeof value.firstAiRowAtMs === "number" && Number.isSafeInteger(value.firstAiRowAtMs)
    && value.firstAiRowAtMs >= 0
    && typeof value.sessionEndedAtMs === "number" && Number.isSafeInteger(value.sessionEndedAtMs)
    && value.sessionEndedAtMs >= value.firstAiRowAtMs
    && (value.sendStartedAtMs === undefined
      || typeof value.sendStartedAtMs === "number"
      && Number.isSafeInteger(value.sendStartedAtMs)
      && value.sendStartedAtMs >= 0 && value.sendStartedAtMs <= value.sessionEndedAtMs)
    && (value.finalized === undefined || typeof value.finalized === "boolean")
    && (value.rating === undefined || value.rating === null || value.rating === "like" || value.rating === "dislike")
  if (value.type === "file_changes") return typeof value.conversationId === "string"
    && typeof value.sendId === "string" && Array.isArray(value.files)
    && value.files.every(file => object(file) && typeof file.path === "string"
      && typeof file.additions === "number" && typeof file.deletions === "number"
      && typeof file.edits === "number")
    && typeof value.additions === "number" && typeof value.deletions === "number"
    && object(value.undo) && ["idle", "running", "settled", "completed"].includes(String(value.undo.status))
    && Array.isArray(value.undo.history)
    && (value.undo.attempts === undefined || Array.isArray(value.undo.attempts)
    && value.undo.attempts.every(attempt => object(attempt)
      && typeof attempt.id === "string" && !!attempt.id
      && typeof attempt.startedAt === "number" && Number.isFinite(attempt.startedAt)
      && ["running", "settled", "completed"].includes(String(attempt.status))
      && Array.isArray(attempt.results)))
  if (value.type === "generated_image") return Array.isArray(value.images)
    && (value.images.length > 0 || value.status === "running" || value.status === "generating" || value.status === "failed")
    && (value.status === undefined || ["running", "generating", "completed", "failed"].includes(String(value.status)))
    && ((value.status === "running" || value.status === "generating" || value.status === "failed")
      ? value.images.length === 0 : value.images.length > 0)
    && value.images.every((image: unknown) => object(image)
      && typeof image.id === "string" && /^[0-9a-f]{64}$/.test(image.id)
      && typeof image.mime === "string" && typeof image.size === "number"
      && Number.isSafeInteger(image.size) && image.size > 0)
  return value.type === "tool" ? typeof value.name === "string" && object(value.payload)
    : (value.type === "user" || value.type === "reply" || value.type === "thinking") && typeof value.content === "string"
}
function structuredRowError(value: unknown): value is HHError {
  return object(value) && typeof value.source === "string" && typeof value.operation === "string"
    && typeof value.type === "string" && typeof value.message === "string"
    && Array.isArray(value.data) && Array.isArray(value.causes)
    && value.causes.every(structuredRowError)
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
