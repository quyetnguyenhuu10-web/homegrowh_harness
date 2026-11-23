export type RootEvent = {
  conversationId: string
  sendId: string
} & (
  | { event: unknown }
  | { kind: "send_finished"; status: "completed" | "failed"; error?: unknown; throughPosition?: string }
  // Native EOF precedes the durable checkpoint/SQLite seal. Its separate
  // frame preserves the original 'Đang chốt phiên' phase without claiming
  // that copying/feedback is safe before a real seal_send receipt.
  | { kind: "native_eof"; sendStartedAtMs: number; sessionEndedAtMs: number;
      firstAiRowAtMs?: number }
  | { kind: "input_included"; inputId: string; turnId: string }
  | { kind: "tool_request"; requestId: string; operation: "executor.tool_dispatch" | "executor.tool_finish";
      args: Record<string, unknown> }
)

export type RootConversation = { id: string; title: string }
