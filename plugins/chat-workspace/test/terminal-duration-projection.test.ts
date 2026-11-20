import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { createToolStatusParser, parseRetryEvent } from "@hh/tool-status"
import { error, isRenderItem, object } from "@hh/desktop-protocol"
import { createDisplayProjectionOwner } from "../../../backend/src/backend/display_projection.js"

const document: unknown = JSON.parse(await readFile(
  new URL(import.meta.resolve("@hh/tool-status/tool_status.json")), "utf8"))
const policy = createDisplayProjectionOwner({
  createToolStatusParser, parseRetryEvent, error, isRenderItem, object,
  toolRowId: (owner, run, turn, call) => JSON.stringify([owner, run, turn, call]),
})

test("native terminal_exited after the TerminalRun tool result preserves per-command durations on replay", async () => {
  expect(policy.displayPayloadTypes(document)).toContain("terminal_exited")
  const start = 1760000000000
  const first = "term-duration-1", second = "term-duration-2"
  const commands = [
    { index: 0, terminalId: first, command: "echo fast", running: false,
      status: "exited", startedAtMs: start, finishedAtMs: start + 2000 },
    { index: 1, terminalId: second, command: "sleep 7", running: true,
      status: "running", startedAtMs: start + 1000 },
  ]
  let secondCompleted = false
  const event = (position: number, type: string, data: unknown) => ({
    row_position: position, timestamp_ms: start + position, source: "sessions_v2", type, data,
    references: [{ type: "desktop_run_id", value: "run-duration" }],
  })
  const snapshot = event(1, "tool_snapshot", {
    turn_id: 1, tool_index: 0, ready: true,
    tool_call: { id: "call-duration", function: {
      name: "TerminalRun", arguments: JSON.stringify({
        commands: ["echo fast", "sleep 7"], pty: false,
      }),
    } },
  })
  const result = event(2, "tool_result", {
    call_id: "call-duration", result: { tool_call_id: "call-duration",
      content: JSON.stringify({ results: [{ ok: true,
        value: { batch: true, pty: false, commands }, error: null }] }) },
  })
  const exited = event(3, "terminal_exited", {
    terminalId: second, startedAtMs: start + 1000, finishedAtMs: start + 8000,
  })
  const projector = () => policy.createDisplayProjection("owner", document, {
    tool: async () => null, row: async () => null,
    terminal: async terminalId => ({ ansiBase64: "",
      completed: terminalId === first || secondCompleted }),
  })
  const durations = (projection: ReturnType<typeof projector>) => {
    const row = projection.changes().rows[0]?.row
    if (row?.type !== "tool" || !object(row.payload.result)
      || !Array.isArray(row.payload.result.commands)) throw Error("Missing terminal result")
    return row.payload.result.commands.map((cmd: unknown) =>
      object(cmd) ? cmd.finishedAtMs : undefined)
  }
  const firstProjection = projector()
  await firstProjection.event(snapshot)
  await firstProjection.event(result)
  expect(durations(firstProjection)).toEqual([start + 2000, undefined])
  secondCompleted = true
  await firstProjection.event(exited)
  expect(durations(firstProjection)).toEqual([start + 2000, start + 8000])
  // A later stream delta must not replace the native completion clock with
  // the original tool result's older running snapshot.
  await firstProjection.terminal({ terminal_id: second, command_id: 1, revision: "4" })
  expect(durations(firstProjection)).toEqual([start + 2000, start + 8000])
  const restore = projector()
  for (const step of [snapshot, result, exited]) await restore.event(step)
  expect(durations(restore)).toEqual([start + 2000, start + 8000])
})
