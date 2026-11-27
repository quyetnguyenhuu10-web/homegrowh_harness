import { expect, test } from "bun:test"
import {
  CLIPBOARD_CHUNK_CHARS, INLINE_CLIPBOARD_CHARS,
  createClipboardChunkOwner, copyTextWithChunks,
} from "../../renderer/src/clipboard_stream.shared_leaf.js"

const token = () => "550e8400-e29b-41d4-a716-446655440000"

test("large clipboard transfer preserves original JSON, emojis and one atomic OS write", async () => {
  const copies: string[] = []
  const owner = createClipboardChunkOwner(text => copies.push(text), token)
  const value = "x".repeat(CLIPBOARD_CHUNK_CHARS - 1) + "🌱"
    + JSON.stringify({ tool_call: { arguments: "測試🌻" },
      tool_result: { original: [{ a: 1, b: ["☕", "raw JSON"] }] } })
    + "🚀".repeat(100) + "tool result ".repeat(2_000_000)
  expect(value.length).toBeGreaterThan(INLINE_CLIPBOARD_CHARS)
  const sent: unknown[] = []
  const result = await copyTextWithChunks(value, async request => {
    sent.push(request)
    return { value: owner.execute(1, request), error: null }
  })
  expect(result).toEqual({ value: true, error: null })
  expect(copies).toEqual([value])
  const parts = sent.filter((item): item is { action: "append"; chunk: string } =>
    typeof item === "object" && item !== null && "action" in item && item.action === "append")
  expect(parts.length).toBeGreaterThan(64)
  expect(parts.every(part => part.chunk.length <= CLIPBOARD_CHUNK_CHARS)).toBe(true)
  expect(parts.some(part => {
    const last = part.chunk.charCodeAt(part.chunk.length - 1)
    return last >= 0xD800 && last <= 0xDBFF
  })).toBe(false)
})

test("invalid chunk ordering, sender or checksum never changes the clipboard", () => {
  const copies: string[] = []
  const owner = createClipboardChunkOwner(text => copies.push(text), token)
  const first = owner.execute(3, { action: "begin" })
  expect(() => owner.execute(4, { action: "append", id: first, index: 0, chunk: "secret" }))
    .toThrow("No authorized")
  expect(() => owner.execute(3, { action: "append", id: first, index: 1, chunk: "skipped" }))
    .toThrow("Invalid clipboard chunk")
  const second = owner.execute(3, { action: "begin" })
  owner.execute(3, { action: "append", id: second, index: 0, chunk: "full content" })
  expect(() => owner.execute(3, {
    action: "commit", id: second, count: 1, length: 12, checksum: "00000000",
  })).toThrow("Incomplete or invalid")
  expect(copies).toEqual([])
  expect(() => owner.execute(3, { action: "commit", id: second, count: 1,
    length: 12, checksum: "00000000" })).toThrow("No authorized")
})

test("IPC failure aborts large clipboard operation without partially copying", async () => {
  let clipboard = "previous text"
  const owner = createClipboardChunkOwner(text => { clipboard = text }, token)
  const result = await copyTextWithChunks("x".repeat(CLIPBOARD_CHUNK_CHARS + 100),
    async request => request.action === "append" && request.index === 1
      ? { value: null, error: { message: "IPC rejected" } }
      : { value: owner.execute(6, request), error: null })
  expect(result).toEqual({ value: null, error: { message: "IPC rejected" } })
  expect(clipboard).toBe("previous text")
})
