import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { createDisplayProjectionOwner } from "../src/backend/display_projection.public.js"
import { createToolStatusParser, parseRetryEvent } from "@hh/tool-status"
import { toolRowId } from "../internal/tool_presentation/src/dispatcher.public.js"
import { error, object, isRenderItem } from "../src/protocol.public.js"

const document = JSON.parse(await readFile(
  new URL(import.meta.resolve("@hh/tool-status/tool_status.json")), "utf8"))
const projection = createDisplayProjectionOwner({
  createToolStatusParser, parseRetryEvent, toolRowId, error, object, isRenderItem,
})
const event = (sendId: string, type: string, data: Record<string, unknown>, position: number,
  source = type === "user_message" ? "host_desktop" : "provider") => ({
  source, type, data, row_position: BigInt(position), timestamp_ms: 100 + position,
  references: [{ type: "desktop_run_id", value: sendId },
    { type: "stream_id", value: "request-stream" }],
})
const rejected = event("unaccepted", "user_message", {
  input_id: "unaccepted", content: "Prompt",
  user_message_failed: true, user_message_failure_stage: "before_request",
}, 1)
const unwantedReply = event("unaccepted", "content_snapshot", {
  phase: "request", content: "Unconfirmed response", }, 2)
const unwantedThinking = event("unaccepted", "reasoning_snapshot", {
  phase: "request", reasoning: "Unconfirmed reasoning", }, 3)
const acceptedUser = event("accepted", "user_message", {
  input_id: "accepted", content: "New prompt",
}, 4)
const acceptedReply = event("accepted", "content_snapshot", {
  phase: "request", content: "Model answered", }, 5)

test("cold history never reprojects response rows belonging to a retracted Send", () => {
  const rows = projection.projectHistory("conversation",
    [rejected, unwantedReply, unwantedThinking, acceptedUser, acceptedReply], [], document)
  expect(rows.map(row => row.type)).toEqual(["user", "reply"])
  expect(rows.every(row => row.type === "user"
    ? row.inputId === "accepted" : row.sendId === "accepted")).toBe(true)
})

test("incremental display cache excludes both sides of a pre-model rejected Send", async () => {
  const live = projection.createDisplayProjection("conversation", document, {
    tool: async () => null, row: async () => null,
    terminal: async () => ({ ansiBase64: "", completed: true }),
  })
  for (const row of [rejected, unwantedReply, unwantedThinking, acceptedUser, acceptedReply])
    await live.event(row)
  const projected = live.changes().rows.map(entry => entry.row)
  expect(projected.map(row => row.type)).toEqual(["user", "reply"])
  expect(projected.some(row => row.sendId === "unaccepted"
    || row.type === "user" && row.inputId === "unaccepted")).toBe(false)
})

test("an unqualified legacy failure flag does not suppress a model-confirmed reply", () => {
  const legacy = event("legacy", "user_message",
    { input_id: "legacy", content: "Earlier user", user_message_failed: true }, 1)
  const answer = event("legacy", "content_snapshot",
    { phase: "request", content: "Actual model reply" }, 2)
  expect(projection.projectHistory("conversation", [legacy, answer], [], document)
    .map(row => row.type)).toEqual(["user", "reply"])
})
