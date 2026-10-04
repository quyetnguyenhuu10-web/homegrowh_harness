export type ConversationAccess = "approval_required" | "full_access" | "read_only"

export type ModelOption = {
  provider: string
  model_id: string
  name: string
  credential_signature: string
}

export type ConversationValue = {
  conversation_id: string
  sandbox: { registry_mode: "refresh" | "reconcile" }
  access_defauls: ConversationAccess
  db_path: string
  internal_repo: Array<{ path: string; access: ConversationAccess | "default" }>
  external_repo: Array<{ path: string; access: ConversationAccess | "default" }>
}

export type RuntimeEvent = {
  row_position?: number | bigint
  kind: string
  sequence: number | bigint
  timestamp_ms: number | bigint
  source: string
  level: number
  type: string
  references: Array<{ type: string; value: string }>
  data: unknown
  command_id?: number | bigint
  state?: string
  result?: unknown
  protocol_version?: number
  exit_code?: number
}

export type CommandResult = {
  command_id: number | bigint
  state: "request" | "streaming" | "finished" | "closed" | "unregistered"
  result: unknown
}

export type RequestStatus = {
  turn_id: number | bigint
  model_finished: boolean
  tools_seen: number | bigint
  tools_completed: number | bigint
  next_tool: { tool_index: number | bigint; tool_call: unknown; ready: boolean } | null
}

export type StaticSessionConfig = Record<string, unknown> & {
  credential_signature: string
  model_id: string
}

export type ChatMessage = { role: "user" | "assistant"; content: string }

export type ToolActivity = {
  id: string
  callId?: string
  name: string
  input: Record<string, unknown>
  rawInput?: string
  status: "pending" | "running" | "completed" | "error"
  title?: string
  output?: string
  metadata?: Record<string, unknown>
  error?: string
  rawError?: unknown
  callPresent?: boolean
  resultPresent?: boolean
}

export type ConversationTimelineMessage = {
  type: "message"
  id?: string
  role: ChatMessage["role"]
  content: string
  activityLabel?: string
  reasoning?: string
  reasoningDone?: boolean
  reasoningStartedAt?: number
  reasoningEndedAt?: number
}

export type ConversationTimelineItem =
  | ConversationTimelineMessage
  | { type: "tool"; tool: ToolActivity }

export type ConversationTimelineWindow = {
  items: ConversationTimelineItem[]
  offset: number
  hasOlder: boolean
  hasNewer: boolean
}

export type TurnHooks = {
  event: (event: RuntimeEvent) => void
  tool: (activity: ToolActivity) => void
  error: (error: unknown) => void
}
