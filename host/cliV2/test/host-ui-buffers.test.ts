import { expect, test } from "bun:test"
import {
  createHostChatActivityBuffer, createHostChatContextUsageBuffer,
  createHostChatRenderBuffer, createHostTerminalDisplayBuffer,
} from "../src/package/host-ui-buffers.js"
import type { ChatRenderBufferChange } from "../src/package/ui-contract.js"

test("Host render buffer owns the transcript, publishes every mutation and keeps banners transient", () => {
  const buffer = createHostChatRenderBuffer()
  const seen: ChatRenderBufferChange[] = []
  buffer.subscribe(change => { seen.push(change) })
  buffer.push({ type: "user", id: "u", content: "hello" })
  buffer.append([{ type: "reply", id: "r", content: "first" }])
  buffer.batch([
    { type: "update", id: "r", item: { type: "reply", id: "r", content: "revised" } },
    { type: "prepend", items: [{ type: "thinking", id: "t", content: "thought" }] },
  ], "older", { requestId: 3, hasMore: false, hasOlder: false })
  expect(buffer.snapshot().map(item => item.id)).toEqual(["t", "u", "r"])
  expect(buffer.snapshot().at(-1)).toEqual({ type: "reply", id: "r", content: "revised" })
  expect(seen.map(change => change.type)).toEqual(["append", "append", "batch"])
  expect(seen.at(-1)).toMatchObject({ type: "batch", response: { requestId: 3 } })
  buffer.push({ type: "error_banner", summary: "offline", raw: "details", status: "error" })
  expect(seen.at(-1)?.type).toBe("error_banner")
  expect(buffer.snapshot().length).toBe(3)
  buffer.trimStart(1)
  buffer.trimEnd(1)
  expect(buffer.snapshot().map(item => item.id)).toEqual(["u"])
  buffer.clear()
  expect(buffer.snapshot()).toEqual([])
  expect(seen.slice(-3).map(change => change.type)).toEqual(["trim_start", "trim_end", "clear"])
})

test("Host activity, context and terminal metadata are independently observable", () => {
  const activity = createHostChatActivityBuffer()
  const context = createHostChatContextUsageBuffer({ used: null, limit: 1000 })
  const activityEvents: string[] = []
  const usageEvents: number[] = []
  activity.subscribe(value => { activityEvents.push(value) })
  context.subscribe(value => { usageEvents.push(value.used ?? -1) })
  activity.set("Đang suy nghĩ")
  activity.set("Đang suy nghĩ")
  context.set({ used: 10, limit: 1000 })
  context.set({ used: 10, limit: 1000 })
  expect(activityEvents).toEqual(["Đang suy nghĩ"])
  expect(usageEvents).toEqual([10])

  const terminal = createHostTerminalDisplayBuffer()
  const kinds: string[] = []
  terminal.subscribe(value => { kinds.push(value.type) })
  terminal.push({ type: "upsert", terminal: { terminalId: "t1", status: "running" } })
  terminal.push({ type: "output", terminalId: "t1", bytes: new Uint8Array([65]) })
  expect(terminal.snapshot()).toEqual([{ terminalId: "t1", status: "running" }])
  terminal.push({ type: "replace", terminals: [] })
  expect(terminal.snapshot()).toEqual([])
  expect(kinds).toEqual(["upsert", "output", "replace"])
})
