import { createToolStatusParser } from "@hh/tool-status"
import rules from "@hh/tool-status/tool_status.json" with { type: "json" }
import type { ChatRenderItem } from "@hh/chat-ui-react/types"
import { batches, type ReasonBatch, type ReasonTool } from "./fixture.js"

/** Replicate real Session V2 Tool Status snapshots + result projection for the demo.
 * Only the reason layout below is custom. No children are executed here. */
const parser = createToolStatusParser(rules)
type ToolItem = Extract<ChatRenderItem, { type: "tool" }>

export function projectParent(batch: ReasonBatch): ToolItem {
  const snapshot = parser.parse({
    source: "sessions_v2", type: "tool_snapshot",
    data: {
      turn_id: 1, tool_index: 0, ready: true,
      tool_call: { id: batch.id, function: {
        name: "Execute", arguments: JSON.stringify({
          statusMessage: batch.statusMessage, calls: batch.children.map(tool =>
            ({ id: tool.id, tool: tool.name, data: tool.data })),
        }),
      } },
    },
  })
  if (snapshot?.kind !== "snapshot") throw Error(`Missing demo parent snapshot: ${batch.id}`)
  const projection = parser.project(snapshot.name, snapshot.arguments)
  if (projection.renderer !== "execute_reason") throw Error("Execute reason projection is not available")
  return {
    id: batch.id, callId: batch.id, type: "tool", name: "execute_reason",
    payload: { statusMessage: String(projection.payload.statusMessage) },
  }
}

export function projectChild(batch: ReasonBatch, child: ReasonTool, index: number): ToolItem {
  const callId = `${batch.id}/child/${child.id}`
  const snapshot = parser.parse({
    source: "sessions_v2", type: "tool_batch_snapshot",
    data: {
      turn_id: 1, tool_index: index, batch_parent_call_id: batch.id, batch_child_id: child.id,
      ready: true, tool_call: {
        id: callId,
        function: { name: child.name, arguments: JSON.stringify(child.data) },
      },
    },
  })
  if (snapshot?.kind !== "snapshot") throw Error(`Missing demo child snapshot: ${callId}`)
  const result = parser.parse({
    source: "sessions_v2", type: "tool_batch_result",
    data: {
      batch_parent_call_id: batch.id, batch_child_id: child.id, call_id: callId,
      result: {
        tool_call_id: callId,
        content: JSON.stringify({ results: [{ ok: true, error: null, value: child.value }] }),
      },
    },
  })
  if (result?.kind !== "result") throw Error(`Missing demo child result: ${callId}`)
  const projection = parser.project(snapshot.name, snapshot.arguments, result.result)
  // SDK renderers receive the same projected payload/lifecycle shape as Chat.
  return {
    id: callId, type: "tool", name: projection.renderer, payload: projection.payload,
    callId, lifecycle: {
      status: "completed", startedAtMs: 1800 * (index + 1),
      finishedAtMs: 1800 * (index + 1) + 2000,
    },
  } as ToolItem
}

export const displayedBatches = batches.map(batch => ({
  ...batch,
  parent: projectParent(batch),
  children: batch.children.map((child, index) => projectChild(batch, child, index)),
}))
