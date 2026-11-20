import { expect, test } from "bun:test"
import { createSessionEventQueue } from
  "../../../package/chat-workspace/internal/event_dispatcher/src/event_buffer.public.js"

test("Session queues the user event before native output and preserves FIFO until EOF", () => {
  const queue = createSessionEventQueue()
  queue.push({ type: "user_message" })
  queue.push({ type: "request_start" }, { type: "content_snapshot" })
  expect(queue.pending()).toBe(3)
  expect(queue.readBatch().events.map((event: { type: string }) => event.type))
    .toEqual(["user_message", "request_start", "content_snapshot"])
})

test("Session queue retains events until an explicit checkpoint ACK", () => {
  const queue = createSessionEventQueue()
  queue.push({ type: "user_message" })
  const first = queue.readBatch()
  expect(first.events).toEqual([{ type: "user_message" }])
  expect(queue.pending()).toBe(1)
  queue.ack(1)
  expect(queue.pending()).toBe(0)
})

test("backend flags the original failed user event without deleting the Session receipt", () => {
  const queue = createSessionEventQueue()
  queue.push({ source: "host_desktop", type: "user_message",
    data: { input_id: "bad", content: "restore without this" } },
    { source: "sessions_v2", type: "request_failed", data: { error: "provider" } },
    { source: "host_desktop", type: "user_message",
      data: { input_id: "good", content: "keep this" } })
  expect(queue.markFailedUserMessage("bad")).toBe(true)
  expect(queue.markFailedUserMessage("absent")).toBe(false)
  const batch = queue.readBatch().events as { type: string; data: Record<string, unknown> }[]
  expect(batch.map(event => event.type))
    .toEqual(["user_message", "request_failed", "user_message"])
  expect(batch[0]?.data.user_message_failed).toBe(true)
  expect(batch[0]?.data.user_message_failure_stage).toBe("before_request")
  expect(batch[1]?.data.user_message_failed).toBeUndefined()
  expect(batch[2]?.data.user_message_failed).toBeUndefined()
  expect(queue.pending()).toBe(3)
  expect(() => queue.markFailedUserMessage("good")).toThrow()
})
