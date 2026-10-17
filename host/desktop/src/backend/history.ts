import type { ChatRenderItem } from "../protocol.js"
import { createToolStatusParser } from "../../lib/tool_status/dist/tool_status.public.js"
import { toolRowId, type ToolRow } from "../../package/event_dispatcher/dist/dispatcher.public.js"
import { error, isRenderItem, object } from "../protocol.js"
import { textRowId, userRowId } from "./transcript.js"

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
      row = { id: userRowId(owner, inputId), type: "user", content: event.data.content, inputId }
    }
    if (event.source === "provider" && stream && event.data.phase === "request") {
      if (event.type === "content_snapshot" && typeof event.data.content === "string")
        row = { id: textRowId(owner, run, stream, "content"), type: "reply", content: event.data.content, streamId: stream }
      if (event.type === "reasoning_snapshot" && typeof event.data.reasoning === "string")
        row = { id: textRowId(owner, run, stream, "reasoning"), type: "thinking", content: event.data.reasoning, streamId: stream }
    }
    if (event.source === "provider" && stream && event.data.phase === "summary"
      && (event.type === "started" || event.type === "summary_snapshot")) row = {
        id: `summary:${owner}:${run}:${stream}`, type: "tool", name: "summary",
        payload: { status: event.type === "started" ? "running" : "completed" },
      }
    const parsed = parser.parse(event)
    if (parsed?.kind === "snapshot") {
      const projected = toolRows.get(toolRowId(owner, run, parsed.turnId, parsed.callId))
      if (projected) {
        if (!isRenderItem(projected)) throw error("history", "Tool parser returned an invalid render row")
        row = projected
      }
    }
    if (row?.id) rows.set(row.id, row)
  }
  return [...rows.values()]
}
