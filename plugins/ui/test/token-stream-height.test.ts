import { expect, test } from "bun:test"
import { createTokenStreamHeight } from "../src/chat_container/token_stream_height.js"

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
