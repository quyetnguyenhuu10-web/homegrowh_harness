import { expect, test } from "bun:test"
import { sessionCurrentFromInput } from "../src/backend/session_current_from_input.js"
import { attachMcpReferences } from "../../package/chat-client/src/send.public.js"
import type { ChatInput } from "../../package/chat-ui-react/src/presentation/chat_container/types.js"

const server = { serverId: "code-graph", name: "Code graph" }

test("MCP references reach the provider by name and ID, including image and reference-only prompts", () => {
  const text = attachMcpReferences("Inspect", [server])
  expect(text).toContain('name: "Code graph"; server_id: "code-graph"')
  const input: ChatInput = { type: "send", id: "input", text: "Inspect", items: { model_id: "model" }, mcpMentions: [server] }
  expect(sessionCurrentFromInput(input, "openai", attachMcpReferences).messages[0]?.content).toBe(text)
  const image = { id: "a".repeat(64), mime: "image/png" as const, size: 1 }
  expect(sessionCurrentFromInput({ ...input, text: "", images: [image] }, "openai", attachMcpReferences).messages[0]?.content)
    .toEqual([{ type: "input_text", text: attachMcpReferences("", [server]) },
      { type: "input_image", image_url: `hhasset:${image.id}.png` }])
  expect(input.text).toBe("Inspect")
})
