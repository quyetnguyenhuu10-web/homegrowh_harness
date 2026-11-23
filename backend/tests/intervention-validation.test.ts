import { expect, test } from "bun:test"
import { createInterventionQueue } from "../../package/chat-client/src/intervention.public.ts"

const input = (id: unknown, text: unknown) => ({ id, text, conversationId: "convA" })

test("draft validation identifies the rejected field without publishing or exposing prompt content", () => {
  const published: unknown[] = []
  const queue = createInterventionQueue((...args) => published.push(args))
  const cases = [
    { id: "", text: "private prompt", field: "id", reason: "required" },
    { id: undefined, text: "private prompt", field: "id", reason: "required" },
    { id: "é".repeat(129), text: "private prompt", field: "id", reason: "too_large", actualBytes: 258, maxBytes: 256 },
    { id: "a\0b", text: "private prompt", field: "id", reason: "nul_character", actualBytes: 3, maxBytes: 256 },
    { id: "draft", text: " \n\t", field: "text", reason: "required" },
    { id: "draft", text: undefined, field: "text", reason: "required" },
    { id: "draft", text: "a".repeat(65537), field: "text", reason: "too_large", actualBytes: 65537, maxBytes: 65536 },
    { id: "draft", text: "ế".repeat(21846), field: "text", reason: "too_large", actualBytes: 65538, maxBytes: 65536 },
    { id: "draft", text: "private\0prompt", field: "text", reason: "nul_character" },
  ]
  for (const { id, text, ...details } of cases) {
    let caught: unknown
    try {
      // Exercise untrusted RPC values, including missing fields.
      queue.add(input(id, text) as Parameters<typeof queue.add>[0], "convA", "send-1")
    } catch (cause) { caught = cause }
    expect(caught).toMatchObject({ source: "chat_workspace", operation: "queue_draft",
      type: "validation_error", data: [details], causes: [] })
    expect(JSON.stringify(caught)).not.toContain("private")
    expect(queue.list("convA")).toEqual([])
  }
  expect(published).toEqual([])
})

test("draft validation accepts exact UTF-8 byte boundaries without truncation", () => {
  const queue = createInterventionQueue(() => {})
  const id = "é".repeat(128)
  const text = "ế".repeat(21845) + "a"
  expect(Buffer.byteLength(id, "utf8")).toBe(256)
  expect(Buffer.byteLength(text, "utf8")).toBe(65536)
  expect(queue.add({ id, text, conversationId: "convA" }, "convA", "send-1")).toMatchObject({ id, text })
  expect(queue.list("convA")[0]?.text).toBe(text)
})
