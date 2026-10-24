import type { ChatRenderItem } from "../protocol.public.js"
import { createToolStatusParser } from "../../lib/tool_status/dist/tool_status.public.js"
import { toolRowId, type ToolRow } from "../../internal/event_dispatcher/dist/dispatcher.public.js"
import { error, isRenderItem, object } from "../protocol.public.js"
import { textRowId, userRowId } from "./transcript.js"

/** The native command ID is allocated before the command is dispatched. Both
 * the local pending row and native events share this exact identity. */
export function cancelRowId(owner: string, run: string, commandId: string | number | bigint): string {
  if (!/^[1-9]\d*$/.test(String(commandId)))
    throw error("cancel", "Cancel command identity must be a positive integer")
  return `cancel:${owner}:${run}:${String(commandId)}`
}

export function pendingCancelRow(owner: string, run: string, commandId: bigint,
  startedAtMs = Date.now()): Extract<ChatRenderItem, { type: "tool" }> {
  return { id: cancelRowId(owner, run, commandId), type: "tool", name: "cancel",
    payload: { status: "running" },
    lifecycle: { status: "running", startedAtMs } }
}

/** Native Cancel events identify one row for both live updates and DB recovery. */
export function cancelRow(owner: string, run: string, event: {
  source: string; type: string; data: unknown; timestamp_ms?: number | bigint
}): Extract<ChatRenderItem, { type: "tool" }> | null {
  if (event.source !== "sessions_v2" || (event.type !== "cancel_started"
    && event.type !== "cancel_finished" && event.type !== "cancel_failed")) return null
  if (!object(event.data) || !/^[1-9]\d*$/.test(String(event.data.command_id)))
    throw error("cancel", "Native Cancel event has no valid command identity")
  const status = event.type === "cancel_started" ? "running"
    : event.type === "cancel_finished" ? "completed" : "failed"
  const at = Number(event.timestamp_ms)
  if (!Number.isSafeInteger(at) || at < 0) throw error("cancel", "Invalid Cancel timestamp")
  return { id: cancelRowId(owner, run, String(event.data.command_id)),
    type: "tool", name: "cancel", payload: { status,
      ...(status === "failed" ? { error: event.data.error } : {}) },
    lifecycle: { status, startedAtMs: at,
      ...(status === "running" ? {} : { finishedAtMs: at }) } }
}

/** Summary uses the same native stream identity in live and durable projections. */
export function summaryRow(owner: string, run: string, event: {
  source?: unknown; type?: unknown; data?: unknown; timestamp_ms?: unknown;
  references?: unknown
}, previous?: ChatRenderItem): Extract<ChatRenderItem, { type: "tool" }> | null {
  if (event.source !== "provider" || !object(event.data) || event.data.phase !== "summary"
    || (event.type !== "started" && event.type !== "summary_snapshot")) return null
  const reference: unknown = Array.isArray(event.references)
    ? event.references.find((ref: unknown) => object(ref) && ref.type === "stream_id") : undefined
  if (!object(reference) || typeof reference.value !== "string" || !reference.value)
    throw error("summary", "Summary event has no native stream_id")
  const at = Number(event.timestamp_ms)
  if (!Number.isSafeInteger(at) || at < 0) throw error("summary", "Invalid Summary timestamp")
  const id = `summary:${owner}:${run}:${reference.value}`
  const startedAtMs = previous?.id === id && previous.type === "tool"
    ? previous.lifecycle?.startedAtMs ?? at : at
  const status = event.type === "started" ? "running" : "completed"
  return { id, type: "tool", name: "summary", payload: { status },
    lifecycle: { status, startedAtMs, ...(status === "completed" ? { finishedAtMs: at } : {}) } }
}

/** Durable history projection; identical IDs to the live producer. No UI diff. */
export function projectHistory(owner: string, events: readonly unknown[], tools: readonly ToolRow[], document: unknown): ChatRenderItem[] {
  const parser = createToolStatusParser(document)
  const toolRows = new Map(tools.map(row => [row.id, row]))
  const rows = new Map<string, ChatRenderItem>()
  for (const event of events) {
    if (!object(event) || !object(event.data) || !Array.isArray(event.references)) continue
    const references = event.references
    const ref = (type: string) => {
      const item: unknown = references.find((r: unknown) => object(r) && r.type === type)
      return object(item) && typeof item.value === "string" ? item.value : undefined
    }
    const run = ref("desktop_run_id") ?? "legacy-history", stream = ref("stream_id")
    let row: ChatRenderItem | undefined
    if (event.type === "user_message" && typeof event.data.content === "string") {
      const inputId = typeof event.data.input_id === "string" ? event.data.input_id : `db:${String(event.row_position)}`
      row = { id: userRowId(owner, inputId), type: "user", content: event.data.content, inputId,
        ...(Array.isArray(event.data.images) ? { images: event.data.images } : {}) }
    }
    if (event.source === "provider" && stream && event.data.phase === "request") {
      if (event.type === "content_snapshot" && typeof event.data.content === "string")
        row = { id: textRowId(owner, run, stream, "content"), type: "reply", content: event.data.content, streamId: stream }
      if (event.type === "reasoning_snapshot" && typeof event.data.reasoning === "string")
        row = { id: textRowId(owner, run, stream, "reasoning"), type: "thinking", content: event.data.reasoning, streamId: stream }
    }
    const summary = summaryRow(owner, run, event)
    if (summary) row = summaryRow(owner, run, event, rows.get(summary.id!))!
    const parsed = parser.parse(event)
    if (parsed?.kind === "snapshot") {
      const projected = toolRows.get(toolRowId(owner, run, parsed.turnId, parsed.callId))
      if (projected) {
        if (!isRenderItem(projected)) throw error("history", "Tool parser returned an invalid render row")
        row = projected
      }
    }
    if (typeof event.source === "string" && typeof event.type === "string") {
      const cancel = cancelRow(owner, run, { source: event.source, type: event.type,
        data: event.data, timestamp_ms: typeof event.timestamp_ms === "number"
          || typeof event.timestamp_ms === "bigint" ? event.timestamp_ms : undefined })
      if (cancel) {
        const existing = rows.get(cancel.id!)
        if (existing?.type === "tool" && existing.lifecycle)
          cancel.lifecycle!.startedAtMs = existing.lifecycle.startedAtMs
        row = cancel
      }
    }
    if (row?.id) rows.set(row.id, row)
  }
  return [...rows.values()]
}
