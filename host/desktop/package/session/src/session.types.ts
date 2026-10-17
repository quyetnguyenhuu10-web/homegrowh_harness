import type { HHError } from "@hh/error-contract"

/** Exact UI ChatInput, enriched by Desktop's trusted conversation owner. */
export type SessionSend = {
  type: "send"
  id: string
  text: string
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
  close(): Promise<void>
}

export type SessionOptions = {
  registry: PluginRegistry
  /** One Desktop-owned Message Hub inbox shared by all conversations. */
  terminal_delta?: { endpoint: string; address: string }
  workspace_path: string
  runtime_config_path: string
  conversation_db_directory: string
  protocol_registry_path: string
  access_options: readonly AccessSelection[]
  /** Host-owned native repo.json lock; revalidate the selected permission
   * while locked and hold until Session and runtime cleanup finishes.
   */
  acquire_access(input: {
    repository_file: string
    runtime_config_path: string
    selected_access: AccessSelection
  }): Promise<AccessLease>
  /** Host-authored prompt, never reconstructed from UI text. */
  context_prompt?: string
}
