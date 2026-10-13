import { expect, test } from "bun:test"
import { createChatActivityBuffer, createChatContextUsageBuffer, createChatRenderBuffer } from "../src/chat_container/buffers.js"
import { createErrorBanner } from "../src/error_banner/index.js"
import { menuItems } from "../src/chat_container/menu_data.js"
import { initialSelection, selectOption, selectedItems } from "../src/chat_container/composer_state.js"
import { searchModels } from "../src/menu_model/search.js"

test("render buffer reproduces TUI append/prepend/update/batch and transient banner semantics", () => {
  const buffer = createChatRenderBuffer()
  const changes: string[] = []
  const off = buffer.subscribe((value) => changes.push(value.type))
  buffer.append([{ id: "a", type: "user", content: "first" }])
  buffer.prepend([{ id: "b", type: "reply", content: "older" }], { requestId: 1, hasMore: false })
  expect(buffer.update("a", { id: "a", type: "reply", content: "updated" })).toBe(true)
  buffer.batch([{ type: "trim_start", count: 1 }, { type: "append", items: [{ id: "c", type: "reply", content: "newer" }] }], "newer", { requestId: 2, hasMore: false })
  buffer.push({ type: "error_banner", summary: "warning", raw: "raw", status: "warning" })
  expect(buffer.snapshot().map((item) => item.id)).toEqual(["a", "c"])
  expect(changes).toEqual(["append", "prepend", "update", "batch", "error_banner"])
  buffer.clear()
  expect(buffer.snapshot()).toEqual([])
  off()
})
test("model choice cascades reasoning effort and preserves access selection", () => {
  const usage = createChatContextUsageBuffer({ used: null, limit: 200000 })
  const menu = menuItems({
    models: [
      { model_id: "a", name: "Alpha", provider: "A", reasoning_efforts: ["low", "high"], reasoning_effort: "high" },
      { model_id: "b", name: "Beta", provider: "B", reasoning_efforts: ["minimal", "medium"], reasoning_effort: "medium" },
    ],
    activeModelId: "a", accessOptions: [{ id: "read_only", description: "Readonly" }, { id: "full_access", description: "Full" }],
    activeAccessId: "full_access", contextUsageBuffer: usage,
  })
  const initial = initialSelection(menu)
  expect(selectedItems(menu, initial)).toEqual({ model_id: "a", reasoning_effort: "high", access: "full_access" })
  expect(selectedItems(menu, selectOption(menu, initial, 0, 1))).toEqual({ model_id: "b", reasoning_effort: "medium", access: "full_access" })
  expect(searchModels(menu[0].kind === "model" ? menu[0].models : [], "bet")).toHaveLength(1)
})
test("observable activity and context updates have unsubscribe semantics", () => {
  const activity = createChatActivityBuffer()
  const seen: string[] = []
  const stop = activity.subscribe((value) => seen.push(value))
  activity.set("Thinking"); activity.set("Thinking"); stop(); activity.set("Reply")
  expect(seen).toEqual(["Thinking"])
  const context = createChatContextUsageBuffer({ used: 2, limit: 100 })
  let count = 0
  context.subscribe(() => { count++ })
  context.set({ used: 2, limit: 100 })
  context.set({ used: 3, limit: 100 })
  expect(count).toBe(1)
})
test("error banner exposes single dismissible notice", () => {
  const banner = createErrorBanner()
  banner.show("one", "raw one", "error")
  banner.show("two", "raw two", "warning")
  expect(banner.current()?.summary).toBe("two")
  banner.dismiss()
  expect(banner.current()).toBeNull()
  banner.dispose()
})
