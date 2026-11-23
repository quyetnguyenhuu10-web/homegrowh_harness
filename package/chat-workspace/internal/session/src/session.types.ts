/** Wire error shape only: normalization and identity stay with the caller's
 * canonical error owner, supplied to Session as a required capability. */
import type { StaticSessionConfig } from "@hh/session-runtime-v2"
export type HHError = {
  source: string; operation: string; type: string; message: string
  data: unknown[]; causes: HHError[]
}
export type NormalizeSessionError = (cause: unknown, context: {
  source: string; operation: string; data?: unknown[]
}) => HHError

/** Exact UI ChatInput, enriched by Desktop's trusted conversation owner. */
export type SessionSend = {
  type: "send"
  id: string
  text: string
  images?: { id: string; mime: string; size: number }[]
  conversation_id: string
  items: {
    model_id: string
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

/** The last native close receipt, without another model-side estimate. */
export type PreviousContextCheckpoint = {
  used: number
  config: Record<string, unknown>
  historyMessageCount: number
  historyFingerprint: string
}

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
/** Root-local per-Send IPC route. Chat's executor endpoint and sandbox policy
 * never cross the machine boundary; the native Session only needs this pipe. */
export type SessionToolExecution = {
  endpoint: string
  address: string
}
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
export type TerminalUnsandboxedRequest = {
  requestId: string; conversationId: string; sendId: string
  turnId: bigint; toolIndex: bigint; toolCallId: string
  commands: readonly string[]; childIndex?: number; childId?: string
  signal: AbortSignal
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
  pause(): Promise<void>
  resume(): Promise<void>
  /** Native ingress acknowledges mailbox receipt only. Provider inclusion is
   * confirmed separately by on_user_message_request_accepted. */
  enqueueUserMessage(inputId: string, content: string): Promise<SessionInterventionReceipt>
}

export type SessionOptions = {
  registry: PluginRegistry
  /** Chat-resolved immutable configuration for this Send. Root may use it to
   * register native Session, but must not resolve a model catalog itself. */
  prepared_static_config?: StaticSessionConfig
  /** Provider for the canonical user-message event, validated by Chat. */
  prepared_model_provider?: string
  /** Chat Workspace owns preparation, native lease, and post-Send release. */
  tool_execution: SessionToolExecution
  /** The real canonical HHError normalizer comes from the composing Host. */
  normalize_error: NormalizeSessionError
  previous_context_checkpoint?: PreviousContextCheckpoint
  /** Consecutive retry budget for a Request that fails before response/tool work.
   * Each failed retry may trigger the next attempt; success ends the cycle. */
  max_request_retries?: number
  /** Backoff display hint before the native command. `attempt` is the upcoming
   * attempt, NOT the count of retries started by the native EventPort. */
  on_retry_waiting?: (info: { attempt: number; maximum: number;
    waitMs: number; failedTurnId: number | bigint; originTurnId: number | bigint }) => void
  /** Host-only interrupt for initialization *before* native Session
   * registration. Once native owns the Session, only SessionControl.cancel
   * may stop it (with its real command identity). */
  preflight_cancel_signal?: AbortSignal
  /** Only a correlated native boundary event confirms pause/resume, not its command ACK. */
  on_pause_state?: (state: "paused" | "running") => void
  /** Host-owned canonical history snapshot from RAM. When present, no DB
   * history read or previous Session commit is needed to start this Send. */
  history_bootstrap?: { messages: readonly unknown[] }
  /** The current user message is derived by Chat Workspace from the exact
   * backend ChatInput request, never reconstructed by querying SQLite. */
  session_current: { provider?: string; model_id?: string; messages: unknown[] }
  /** One Send's Host-authorized, volatile model definition, never written to disk. */
  model_override?: Record<string, unknown>
  /** Persist the isolated final native config before runtime registration.
   * A rejected receipt aborts Send before any provider request is started. */
  on_session_config?: (config: Record<string, unknown>) => Promise<void>
  /** One Desktop-owned Message Hub inbox shared by all conversations. */
  terminal_delta?: { endpoint: string; address: string }
  /** Trusted Host-owned MCP service, shared across conversations. */
  mcp?: { endpoint: string; address: string }
  workspace_path: string
  runtime_config_path: string
  conversation_db_directory: string
  /** Trusted path of this exact flat conversation; independent of repo link. */
  conversation_directory?: string
  protocol_registry_path: string
  /** Explicit consent for a ready RequestWorkspaceAccess model tool. */
  /** Return Chat-validated canonical path when approved. A boolean true is
   * accepted only for legacy standalone callers and is locally validated. */
  request_workspace_access?: (request: WorkspaceAccessRequest) => Promise<boolean | string>
  authorize_workspace_write?: (path: string) => Promise<void>
  /** Explicit consent for a ready ExtensionDeploy; cannot be given by model arguments. */
  request_extension_deploy?: (request: ExtensionDeployRequest) => Promise<boolean>
  /** Explicit consent for each ready TerminalRun with sandbox:false. */
  request_terminal_unsandboxed?: (request: TerminalUnsandboxedRequest) => Promise<boolean>
  /** Chat's executor alone stores and consumes sandbox:false approval. */
  authorize_terminal_unsandboxed?: (request: {
    turnId: bigint; toolIndex: bigint; toolCallId: string
    commands: readonly string[]; childIndex?: number
  }) => Promise<void>
  /** Trusted Chat Workspace text delivery; ID is derived from the real ready tool call. */
  send_message?: (request: { id: string; conversationId: string; text: string }) => Promise<unknown>
  list_conversations?: () => Promise<unknown>
  /** Trusted backend-to-Electron Host control buffer; never invoke renderer directly. */
  extension_control?: (request: ExtensionControlRequest, signal: AbortSignal) => Promise<unknown>
  /** Called by the ordered native reader before forwarding the first provider
   * response for a Request proven to contain this exact intervening input. */
  on_user_message_request_accepted?: (input: {
    conversationId: string; sendId: string; inputId: string; turnId: number | bigint
  }) => Promise<void>
  /** Host-authored prompt, never reconstructed from UI text. */
  context_prompt?: string
}
