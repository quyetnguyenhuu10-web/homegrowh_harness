import { expect, test } from "bun:test"
import { createTestDesktopUiState as createDesktopUiState } from "./support/desktop_state.js"
import type { ChatRenderItem, ChatRenderBufferChange } from "../../../package/chat-ui-react/src/presentation/chat_container/types.js"

const full = (rows: readonly ChatRenderItem[]) => ({
  type: "render" as const, conversationId: "owner", viewId: "view",
  change: { type: "batch" as const, mutations: [
    { type: "clear" as const },
    { type: "append" as const, items: rows },
  ] },
})

test("active Session full redraws reconcile into one persistent UI buffer with no historical remount", () => {
  const ui = createDesktopUiState()
  const view = ui.open("owner", "view")
  const buffer = view.buffer
  const notifications: ChatRenderBufferChange[] = []
  buffer.subscribe(change => notifications.push(change))
  const history: ChatRenderItem[] = Array.from({ length: 180 }, (_unused, i) =>
    ({ type: "reply", id: "history-" + i, content: "Archived content " + i }))
  const first = [...history, { type: "reply", id: "live", content: "chunk 1" } satisfies ChatRenderItem]

  ui.receive(full(first))
  expect(buffer.snapshot().map(row => row.id)).toEqual(first.map(row => row.id))
  const before = buffer.snapshot()
  const baseline = notifications.length
  for (let i = 0; i < 40; i++) ui.receive(full(structuredClone(first)))
  expect(notifications).toHaveLength(baseline)
  expect(buffer.snapshot()[100]).toBe(before[100])
  expect(ui.current()?.buffer).toBe(buffer)

  const streamed = structuredClone(first)
  const tail = streamed.at(-1)!
  if (tail.type !== "reply") throw Error("Expected reply tail")
  tail.content = "chunk 2"
  ui.receive(full(streamed))
  expect(notifications).toHaveLength(baseline + 1)
  expect(notifications.at(-1)).toMatchObject({
    type: "batch", mutations: [{ type: "update", id: "live" }],
  })
  expect(buffer.snapshot()[100]).toBe(before[100])
  const updatedLive = buffer.snapshot().at(-1)

  const inserted: ChatRenderItem[] = [
    ...structuredClone(streamed.slice(0, 100)),
    { type: "user", id: "late-user", content: "Inserted between existing turns" },
    ...structuredClone(streamed.slice(100)),
  ]
  ui.receive(full(inserted))
  expect(buffer.snapshot().map(row => row.id)).toEqual(inserted.map(row => row.id))
  expect(buffer.snapshot()[101]).toBe(before[100])
  expect(buffer.snapshot().at(-1)).toBe(updatedLive)
  expect(notifications.at(-1)).toMatchObject({
    type: "batch", mutations: [{ type: "splice", index: 100, deleteCount: 0 }],
  })
  expect(notifications.every(change => change.type !== "clear" &&
    (change.type !== "batch" || !change.mutations.some(m => m.type === "clear")))).toBe(true)

  const afterInsert = notifications.length
  expect(ui.resync({
    conversationId: "owner", viewId: "view", atTail: true,
    rows: structuredClone(inserted), activities: [],
  })).toBe(true)
  expect(notifications).toHaveLength(afterInsert)
  expect(buffer.snapshot()[101]).toBe(before[100])
  expect(buffer.snapshot().at(-1)).toBe(updatedLive)
})
