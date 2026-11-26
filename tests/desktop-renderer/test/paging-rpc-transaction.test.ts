import { expect, test } from "bun:test"
import { pageRpcChange } from "@hh/chat-client/receipts"
import type { ChatRenderBufferChange } from "@hh/desktop-protocol/types"
import { createDesktopUiState } from "../../../workspace-frontend/src/ui/state.public.js"
import { error, isRenderItem } from "@hh/desktop-protocol"

const page = { type: "page" as const, requestId: 41, direction: "older" as const }
const change = { type: "batch" as const, direction: "older" as const,
  mutations: [{ type: "prepend" as const, items: [
    { type: "reply" as const, id: "older-1", content: "Historical answer" },
  ] }], response: { requestId: 41, hasMore: true, hasOlder: true, hasNewer: false } }

test("the RPC carries the actual historical rows with a matching requestId", () => {
  expect(pageRpcChange(change, page)).toBe(change)
})
test("a busy or replaced backend view explicitly rejects one page request", () => {
  expect(pageRpcChange(false, page)).toBeNull()
})
test("stale response identity and direction cannot change the active timeline", () => {
  expect(() => pageRpcChange({ ...change, response: { ...change.response, requestId: 40 } }, page)).toThrow()
  expect(() => pageRpcChange({ ...change, direction: "newer" }, page)).toThrow()
  expect(() => pageRpcChange({ ...change, response: null }, page)).toThrow()
  expect(() => pageRpcChange(true, page)).toThrow()
})

test("HTTP page result updates exactly the selected view without waiting for SSE", () => {
  const ui = createDesktopUiState({ error, isRenderItem })
  const first = ui.open("conversation-a", "view-a")
  const accepted = pageRpcChange<ChatRenderBufferChange>(JSON.parse(JSON.stringify(change)), page)!
  ui.receive({ type: "render", conversationId: "conversation-a", viewId: "view-a", change: accepted })
  expect(first.buffer.snapshot().map(row => row.id)).toEqual(["older-1"])
  const next = ui.open("conversation-b", "view-b")
  ui.receive({ type: "render", conversationId: "conversation-a", viewId: "view-a", change: accepted })
  expect(next.buffer.snapshot()).toHaveLength(0)
})
