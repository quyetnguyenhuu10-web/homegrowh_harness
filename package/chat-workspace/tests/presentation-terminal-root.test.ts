import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { createWorkspacePresentationOwner } from "../src/backend/presentation.public.ts"

const toolDocument = JSON.parse(await readFile(
  new URL(import.meta.resolve("@hh/tool-status/tool_status.json")), "utf8"))
const tokenDocument = JSON.parse(await readFile(
  new URL(import.meta.resolve("@hh/parse-token/token.json")), "utf8"))
const unusedDisplay = {
  displayPayloadTypes: () => [],
  isDisplayTool: () => false,
  isDisplayEvent: () => false,
  createDisplayProjection: () => { throw Error("Display history is outside this test") },
}
const batch = {
  streamId: "chat-native-terminal",
  after: 0,
  through: 2,
  frames: [
    { conversationId: "conversation", terminalId: "term-a", kind: "output" as const,
      bytesBase64: Buffer.from("hi").toString("base64") },
    { conversationId: "conversation", terminalId: "term-a", kind: "completed" as const,
      bytesBase64: "" },
  ],
}

test("Chat projects terminal frames then sends the original ordered frames to Root before ACK", async () => {
  const calls: { op: string; args: Record<string, unknown> }[] = []
  const owner = createWorkspacePresentationOwner({
    toolDocument, tokenDocument, display: unusedDisplay,
    callRoot: async (op, args) => {
      calls.push({ op, args })
      return { duplicate: calls.length > 2 }
    },
    emit: () => {},
  })
  try {
    expect(await owner.terminal({ conversationId: "conversation", batch })).toBe(true)
    expect(calls).toHaveLength(2)
    expect(calls.map(call => call.op)).toEqual(["root.terminal.output", "root.terminal.output"])
    expect(calls.map(call => (call.args.frame as { cursor: number }).cursor)).toEqual([1, 2])
    expect(calls.map(call => (call.args.frame as { command_id: number }).command_id)).toEqual([1, 1])
    expect((calls[0]!.args.frame as { bytes_base64: string }).bytes_base64)
      .toBe(batch.frames[0]!.bytesBase64)
    // A remote ACK loss replays the same batch. Chat's local projection
    // deduplicates; Root is allowed to acknowledge duplicate transport frames.
    expect(await owner.terminal({ conversationId: "conversation", batch })).toBe(true)
    expect(calls).toHaveLength(4)
  } finally { await owner.close() }
})

test("Chat does not acknowledge a terminal inbox batch when Root rejects its receipt", async () => {
  const original = { source: "root", operation: "terminal_output", type: "storage_error",
    message: "Root storage unavailable", data: [{ stage: "write" }], causes: [] }
  let attempts = 0
  const owner = createWorkspacePresentationOwner({
    toolDocument, tokenDocument, display: unusedDisplay,
    callRoot: async () => {
      attempts++
      if (attempts === 1) throw original
      return { duplicate: false }
    },
    emit: () => {},
  })
  try {
    await expect(owner.terminal({ conversationId: "conversation", batch }))
      .rejects.toEqual(original)
    expect(await owner.terminal({ conversationId: "conversation", batch })).toBe(true)
    expect(attempts).toBe(3)
  } finally { await owner.close() }
})

test("invalid Root terminal receipt is a six-field Chat protocol error", async () => {
  const owner = createWorkspacePresentationOwner({
    toolDocument, tokenDocument, display: unusedDisplay,
    callRoot: async () => ({ saved: true }),
    emit: () => {},
  })
  try {
    await expect(owner.terminal({ conversationId: "conversation", batch }))
      .rejects.toMatchObject({
        source: "chat_workspace", operation: "presentation_terminal",
        type: "protocol_error", message: "Invalid Root terminal persistence receipt",
        data: [], causes: [],
      })
  } finally { await owner.close() }
})
