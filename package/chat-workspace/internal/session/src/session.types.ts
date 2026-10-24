import type { HHError } from "@hh/error-contract"
import type { RuntimeState } from "./runtime_state.js"

/** Exact UI ChatInput, enriched by Desktop's trusted conversation owner. */
export type SessionSend = {
  type: "send"
  id: string
  text: string
  images?: { id: string; mime: string; size: number }[]
  conversation_id: string
  items: {
    model_id: string
    access: string
    reasoning_effort?: string
    [name: string]: unknown
  }
}

export type SessionEvent = {
  kind: string
  sequence: number | bigint
  timestamp_ms: number | bigint
  source: string
  level: number
  type: string
  references: readonly { type: string; value: string }[]
  data: unknown
  command_id?: number | bigint
  state?: string
  result?: unknown
}

/** Caller owns the buffer and its lifecycle. Push is a synchronous handoff:
 * failure must reject the Session, not silently discard events.
 */
export type SessionEventBuffer = { push(...events: SessionEvent[]): number }

/** Exactly the Plugin Service resolve/invoke Result/handle protocol. */
export type PluginResult<T> =
  | { value: T; error: null }
  | { value: null; error: HHError }
export type PluginHandle = {
  invoke(name: string, input: Record<string, unknown>): Promise<PluginResult<unknown>>
}
export type PluginRegistry = {
  resolve(capability: string): Promise<PluginResult<PluginHandle>>
}
export type AccessSelection = {
  id: string
  filesystem_access: "read_only" | "read_write"
  network_access: "none" | "internet_client"
}
export type AccessLease = {
  network_access: "none" | "internet_client"
  host_loopback?: boolean
  close(): Promise<void>
}
export type FilesystemMode = "workspace_rw_deny" | "workspace_rw_ask" | "workspace_rw_auto" | "workspace_ro_ask"
export type WorkspaceAccessRequest = {
  requestId: string; conversationId: string; sendId: string
  turnId: bigint; toolIndex: bigint; toolCallId: string
  path: string; reason?: string; signal: AbortSignal
}
export type ExtensionDeployRequest = {
  requestId: string; conversationId: string; sendId: string
  turnId: bigint; toolIndex: bigint; toolCallId: string
  extensionId: string; install: boolean; signal: AbortSignal
}
export type ExtensionControlRequest =
  | { method: "list"; conversationId: string }
  | { method: "deploy"; conversationId: string; extensionId: string; install: boolean }
  | { method: "open"; conversationId: string; extensionId: string }

export type SessionInterventionReceipt = {
  input_id: string; status: "queued" | "duplicate"; queue_depth: number
}
export type SessionControl = {
  conversationId: string
  cancel(onAllocated?: (commandId: bigint) => void): Promise<void>
  /** Native ingress acknowledges mailbox receipt only. Provider inclusion is
   * confirmed separately by on_user_message_request_accepted. */
  enqueueUserMessage(inputId: string, content: string): Promise<SessionInterventionReceipt>
}

export type SessionOptions = {
  registry: PluginRegistry
  /** The current user message is derived by Chat Workspace from the exact
   * backend ChatInput request, never reconstructed by querying SQLite. */
  session_current: { provider?: string; model_id?: string; messages: unknown[] }
  /** Backend lifetime store shared by per-Send facades, seeded from durable
   * tool results on cold conversation restore, then updated from live results.
   * Caller clears on conversation deletion/Host shutdown. */
  runtime_states?: Map<string, RuntimeState>
  /** One Send's Host-authorized, volatile model definition, never written to disk. */
  model_override?: Record<string, unknown>
  /** One Desktop-owned Message Hub inbox shared by all conversations. */
  terminal_delta?: { endpoint: string; address: string }
  /** Trusted Host-owned MCP service, shared across conversations. */
  mcp?: { endpoint: string; address: string }
  workspace_path: string
  runtime_config_path: string
  conversation_db_directory: string
  protocol_registry_path: string
  access_options: readonly AccessSelection[]
  /** Selected by trusted Host for this Send; never inferred from model text. */
  filesystem_mode?: FilesystemMode
  /** Host-confirmed independent localhost grant; denied for old conversations. */
  host_loopback?: boolean
  /** Explicit consent for a ready RequestWorkspaceAccess model tool. */
  request_workspace_access?: (request: WorkspaceAccessRequest) => Promise<boolean>
  /** Explicit consent for a ready ExtensionDeploy; cannot be given by model arguments. */
  request_extension_deploy?: (request: ExtensionDeployRequest) => Promise<boolean>
  /** Trusted backend-to-Electron Host control buffer; never invoke renderer directly. */
  extension_control?: (request: ExtensionControlRequest, signal: AbortSignal) => Promise<unknown>
  /** Called by the ordered native reader before forwarding the first provider
   * response for a Request proven to contain this exact intervening input. */
  on_user_message_request_accepted?: (input: {
    conversationId: string; sendId: string; inputId: string; turnId: number | bigint
  }) => Promise<void>
  /** Host-owned native repo.json lock; revalidate the selected permission
   * while locked and hold until Session and runtime cleanup finishes.
   */
  acquire_access(input: {
    repository_file: string
    runtime_config_path: string
    selected_access: AccessSelection
    selected_host_loopback: boolean
  }): Promise<AccessLease>
  /** Host-authored prompt, never reconstructed from UI text. */
  context_prompt?: string
}
