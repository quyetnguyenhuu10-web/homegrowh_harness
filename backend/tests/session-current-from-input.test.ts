import { expect, test } from "bun:test"
import { sessionCurrentFromInput } from "../src/backend/session_current_from_input.js"
import { attachMcpReferences } from "@hh/chat-client/send"
import type { ChatInput } from "../../package/chat-workspace/src/protocol.public.js"

const input: ChatInput = { type: "send", id: "input-3", conversationId: "abc", text: "Continue",
  items: { model_id: "model-A", access: "none" } }

test("current message is constructed directly from the incoming UI request, not display RAM or SQLite", () => {
  expect(sessionCurrentFromInput(input, "openai", attachMcpReferences)).toEqual({
    provider: "openai", model_id: "model-A",
    messages: [{ role: "user", content: "Continue" }],
  })
})

test("the current request preserves image assets without querying SQLite", () => {
  const image = { id: "a".repeat(64), mime: "image/jpeg", size: 200 }
  const result = sessionCurrentFromInput({ ...input, images: [image] }, "openai", attachMcpReferences)
  expect(result.messages).toEqual([{ role: "user", content: [
    { type: "input_text", text: "Continue" },
    { type: "input_image", image_url: `hhasset:${image.id}.jpg` },
  ] }])
  expect(() => sessionCurrentFromInput({ ...input, images: [{ ...image, id: "bad" }] }, "openai", attachMcpReferences))
    .toThrow()
})
