export type TimelineError = {
  source: string; operation: string; type: string; message: string
  data: unknown[]; causes: TimelineError[]
}
/** Structural row metadata, not an application wire schema. All other fields are caller-owned. */
export type TimelineRow = { id?: string; sendId?: string; activeSessionId?: string }
export type TimelineOptions<R extends TimelineRow> = {
  /** Defaults to structuredClone. An identity copier explicitly transfers ownership;
   * only use it behind another isolation boundary (e.g. an owned worker mailbox). */
  copy?: (row: R) => R
}
export type HistoryDirection = "latest" | "older" | "newer"
export type PageRequest = { direction: "older" | "newer"; requestId: number }
export type RowMutation<R> =
  | { type: "clear" }
  | { type: "append" | "prepend"; items: readonly R[] }
  | { type: "update"; id: string; item: R }
  | { type: "trim_start" | "trim_end"; count: number }
export type WindowChange<R> = { type: "batch"; mutations: RowMutation<R>[];
  direction?: "older" | "newer";
  response?: { requestId: number; hasMore: boolean; hasOlder: boolean; hasNewer: boolean } }
export type TextIdentity = { conversationId: string; sendId: string; streamId: string }
export type TextChannel = "content" | "reasoning"
export type TextFragment = { channel: TextChannel; text: string }
export type TextRow = { id: string; type: "reply" | "thinking"; content: string; streamId: string;
  tokenStream?: { ownerId: string; frame: number };
  lifecycle?: { status: "running" | "completed"; startedAtMs: number; finishedAtMs?: number } }
