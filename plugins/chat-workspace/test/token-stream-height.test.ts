import { expect, test } from "bun:test"
import { createTokenStreamHeight, createTokenStreamHeightBatch } from "../../../package/chat-workspace/src/presentation/chat_container/token_stream_height.js"

test("only token frames raise the floor of their own row", () => {
  let measured = 140
  const attributes = new Map<string, string>()
  const content = {
    get scrollHeight() { return measured },
    style: {
      get minHeight() { return attributes.get("min-height") ?? "" },
      set minHeight(value: string) { attributes.set("min-height", value) },
      removeProperty(name: string) { attributes.delete(name) },
    },
  }
  const floor = createTokenStreamHeight(content)
  floor.capture(undefined)
  expect(content.style.minHeight).toBe("")

  floor.capture({ ownerId: "content:request-1", frame: 1 })
  expect(content.style.minHeight).toBe("140px")
  measured = 210
  floor.capture({ ownerId: "content:request-1", frame: 1 })
  expect(content.style.minHeight).toBe("140px") // non-token layout changes do not capture
  floor.capture({ ownerId: "content:request-1", frame: 2 })
  expect(content.style.minHeight).toBe("210px")
  measured = 90
  floor.capture({ ownerId: "content:request-1", frame: 3 })
  expect(content.style.minHeight).toBe("210px") // short-lived Markdown shrink

  measured = 80
  floor.capture({ ownerId: "reasoning:request-2", frame: 4 })
  expect(content.style.minHeight).toBe("80px") // a different stream cannot inherit this floor
  floor.capture(undefined)
  expect(content.style.minHeight).toBe("") // completed row uses normal auto height
})

test("thinking and reply heights are all read before either floor is written", async () => {
  const operations: string[] = []
  const floor = (id: string) => createTokenStreamHeight({
    get scrollHeight() { operations.push(`read:${id}`); return 100 },
    style: { removeProperty() { return "" }, set minHeight(_value: string) { operations.push(`write:${id}`) } },
  })
  const batch = createTokenStreamHeightBatch()
  const thinking = floor("thinking"), reply = floor("reply")
  batch.capture(thinking, { ownerId: "thinking", frame: 1 })
  batch.capture(reply, { ownerId: "reply", frame: 1 })
  batch.capture(reply, { ownerId: "reply", frame: 2 })
  expect(operations).toEqual([])
  await Promise.resolve()
  expect(operations).toEqual(["read:thinking", "read:reply", "write:thinking", "write:reply"])
  batch.capture(reply, { ownerId: "reply", frame: 2 })
  await Promise.resolve()
  expect(operations).toHaveLength(4)
})

test("unmount cancels pending height work without consuming a newer generation", async () => {
  let reads = 0
  const floor = createTokenStreamHeight({
    get scrollHeight() { reads++; return 100 },
    style: { removeProperty() { return "" }, set minHeight(_value: string) {} },
  })
  const batch = createTokenStreamHeightBatch()
  batch.capture(floor, { ownerId: "old", frame: 1 })
  batch.clear()
  await Promise.resolve()
  expect(reads).toBe(0)
  batch.capture(floor, { ownerId: "new", frame: 1 })
  await Promise.resolve()
  expect(reads).toBe(1)
})
