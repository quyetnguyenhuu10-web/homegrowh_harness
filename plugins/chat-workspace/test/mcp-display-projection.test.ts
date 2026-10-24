import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { createDisplayProjection, type DisplayTool } from "../../../package/chat-workspace/src/backend/display_projection.js"
import type { ChatRenderItem } from "../src/protocol.js"

const document: unknown = JSON.parse(readFileSync(resolve(import.meta.dir,
  "../../../package/chat-workspace/lib/tool_status/tool_status.json"), "utf8"))
const owner = "mcp-display"
const origin = { kind: "mcp", server_id: "github", server_name: "GitHub MCP", generation: "g1", tool_name: "search" }
const refs = [{ type: "desktop_run_id", value: "send-1" }]
const event = (type: string, data: Record<string, unknown>, position: number) => ({
  source: "sessions_v2", type, data, references: refs,
  row_position: BigInt(position), timestamp_ms: BigInt(1760000000000 + position),
})

test("MCP tool identity creates one running row, completes it, and survives indexed-cache restore", async () => {
  const previousRows = new Map<string, ChatRenderItem>()
  const previousTools = new Map<string, DisplayTool>()
  const access = {
    tool: async ({ call_id }: { call_id?: string }) =>
      [...previousTools.values()].find(tool => tool.call_id === call_id) ?? null,
    row: async (id: string) => previousRows.get(id) ?? null,
    terminal: async () => ({ ansiBase64: "", completed: false }),
  }
  const create = () => createDisplayProjection(owner, document, access)
  const live = create()
  const alias = "mcp_a1b2c3d4e5f67890_search"
  const snapshot = event("tool_snapshot", { origin, turn_id: 1, tool_index: 0, ready: true,
    tool_call: { id: "call-mcp-1", type: "function",
      function: { name: alias, arguments: '{"query":"issue"}' } } }, 1)
  await live.event(snapshot)
  const running = live.changes()
  expect(running.rows).toHaveLength(1)
  expect(running.rows[0]?.row).toMatchObject({
    type: "tool", name: "mcp", lifecycle: { status: "running" },
    payload: { mcpName: "GitHub MCP", rawResult: null },
  })
  for (const { id, row } of running.rows) previousRows.set(id, row)
  for (const tool of running.tools) previousTools.set(tool.id, tool)

  // A new projector has no in-memory MCP route. The durable result event still
  // has its Session-owned origin, so it can complete the cached running row.
  const restored = create()
  const originalJson = '{"ok":true,"value":{"issues":[{"id":12}]}}'
  await restored.event(event("tool_result", {
    origin, call_id: "call-mcp-1", result: { role: "tool", tool_call_id: "call-mcp-1",
      content: originalJson },
  }, 2))
  expect(restored.changes().rows).toHaveLength(1)
  const completed = restored.changes().rows[0]?.row
  expect(completed).toMatchObject({
    id: running.rows[0]?.id, type: "tool", name: "mcp",
    lifecycle: { status: "completed" },
    payload: { mcpName: "GitHub MCP", rawResult: originalJson },
  })
})
