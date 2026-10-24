import { expect, test } from "bun:test"
import { createChatRenderBuffer } from "../../../package/chat-workspace/src/presentation/chat_container/buffers.js"
import type { ChatRenderBufferChange, ChatRenderItem } from "../../../package/chat-workspace/src/presentation/chat_container/types.js"

test("UI owns diff: optimistic user echo and identical snapshots retain objects without publishing", () => {
  const user: ChatRenderItem = { id: "send-1", inputId: "send-1", type: "user", content: "hi" }
  const buffer = createChatRenderBuffer()
  const changes: ChatRenderBufferChange[] = []
  buffer.subscribe(change => changes.push(change))
  buffer.push(user)
  buffer.push({ ...user })
  buffer.append([{ ...user }])
  buffer.prepend([{ ...user }])
  buffer.batch([{ type: "append", items: [{ ...user }] }])
  expect(buffer.update("send-1", { ...user })).toBe(true)
  expect(buffer.snapshot()).toHaveLength(1)
  expect(buffer.snapshot()[0]).toBe(user)
  expect(changes).toHaveLength(1)
})
test("stream fragments, snapshots and repeated pages patch the same row without extra append", () => {
  const buffer = createChatRenderBuffer([{ id: "reply-1", type: "reply", content: "a" }])
  const changes: ChatRenderBufferChange[] = []
  buffer.subscribe(change => changes.push(change))
  buffer.append([{ id: "reply-1", type: "reply", content: "ab" }])
  const complete = buffer.snapshot()[0]
  buffer.prepend([{ id: "older", type: "user", content: "old" }, { id: "reply-1", type: "reply", content: "ab" }],
    { requestId: 1, hasMore: false })
  expect(buffer.snapshot().map(item => item.id)).toEqual(["older", "reply-1"])
  expect(buffer.snapshot()[1]).toBe(complete)
  expect(changes[0]).toMatchObject({ type: "batch", mutations: [{ type: "update", id: "reply-1" }] })
  expect(changes[1]).toMatchObject({ type: "prepend", items: [{ id: "older" }] })
})
test("batch window reset retains unchanged user objects; duplicate IDs inside one page fold once", () => {
  const user: ChatRenderItem = { id: "send", type: "user", content: "pending" }
  const buffer = createChatRenderBuffer([user])
  buffer.batch([{ type: "clear" }, { type: "append", items: [
    { id: "old", type: "reply", content: "a" }, { id: "old", type: "reply", content: "ab" }, { ...user },
  ] }])
  expect(buffer.snapshot()).toHaveLength(2)
  expect(buffer.snapshot()[0]).toMatchObject({ id: "old", content: "ab" })
  expect(buffer.snapshot()[1]).toBe(user)
})
