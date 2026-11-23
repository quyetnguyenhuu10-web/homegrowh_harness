/** A declaration-only lifecycle port, independent of any request protocol.
 * The respective Public owner supplies its canonical event union. */
import type { DesktopRequest } from "@hh/desktop-protocol/types"
import type { SessionOptions } from "@hh/desktop-session/types"

/** Chat supplies an already-prepared native Session Config; Root's Host
 * validates its model identity and grants the native Send admission. Root-
 * local protocol/runtime filesystem paths MUST NOT cross this HTTP boundary. */
type StaticConfig = NonNullable<SessionOptions["prepared_static_config"]>
export type ChatStaticConfig = Omit<StaticConfig, "protocol" | "runtime"> & {
  protocol: Omit<StaticConfig["protocol"], "registry_path">
  runtime: Omit<StaticConfig["runtime"], "runtime_path">
}
export type ChatPreparedModel = {
  staticConfig: ChatStaticConfig
  provider: string
  profile: { vendor: string; endpoint: string }
}

/** Chat sends an immutable selected model; local tool IPC never crosses HTTP. */
export type TrustedSessionSend = (request: DesktopRequest, model: ChatPreparedModel) =>
  Promise<{ accepted: boolean; sendId: string }>

/** Declaration-only mirror of the native EventPort event struct. This
 * private HTTP wire carries an event unchanged; no parser, projection or
 * semantic reinterpretation is authorized by this transport contract. */
export type CanonicalSessionEvent = {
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

export type PrivateSessionEvent = Readonly<{
  conversationId: string
  sendId: string
  event: CanonicalSessionEvent
}>

/** Root's terminal proof for one Send. Emitted only after native closure,
 * Session DB handoff and Root-owned per-Send route cleanup have completed.
 * This is transport metadata, never a synthetic native EventPort event. */
export type PrivateSendFinished = Readonly<{
  kind: "send_finished"
  conversationId: string
  sendId: string
  status: "completed" | "failed"
}>

/** Root only transports a correlated request over its existing private SSE.
 * Chat remains the business owner; its Result returns on Chat→Root HTTP. */
export type PrivateWorkspaceRequest = Readonly<{
  kind: "workspace_request"
  requestId: string
  operation: string
  args: unknown
}>

/** Native Session tool request transported on Root's existing ordered SSE.
 * Chat performs the tool locally and POSTs the unchanged native result back.
 * This envelope never enters the EventPort/Tool Status renderer. */
export type PrivateToolRequest = Readonly<{
  kind: "tool_request"
  requestId: string
  conversationId: string
  sendId: string
  operation: "executor.tool_dispatch" | "executor.tool_finish"
  args: Record<string, unknown>
}>

/** Both variants share one ordered SSE cursor/replay sequence. */
export type PrivateSessionFrame = PrivateSessionEvent | PrivateSendFinished
  | PrivateToolRequest | PrivateWorkspaceRequest

export type ChatWorkspaceServer<Event> = {
  readonly url: string
  /** Optional, independently authenticated LAN renderer URL. */
  readonly remoteUrl?: string
  emit(event: Event): void
  /** One private Root -> Workspace stream; never enters the UI event journal. */
  emitSessionEvent(input: PrivateSessionFrame): void
  close(): Promise<void>
}
