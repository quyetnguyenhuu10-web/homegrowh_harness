import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { createToolEventDispatcher } from "../../../package/chat-workspace/internal/event_dispatcher/src/dispatcher.public.js"

const document: unknown = JSON.parse(await readFile(
  new URL(import.meta.resolve("@hh/tool-status/tool_status.json")), "utf8"))

test("terminal_started preserves the active pipe's feedback proof and own running clock before tool_result", () => {
  const dispatcher = createToolEventDispatcher({
    document, autoDispatch: false,
    database: { invoke: async () => ({ value: null, error: null }) },
    locateConversation: () => ({ directory: "unused", file: "unused.db" }),
  })
  const send = dispatcher.sessionBuffer("conversation", "send-1")
  const now = Date.now()
  const event = (sequence: number, type: string, data: unknown, at = now) => ({
    kind: "event", sequence, timestamp_ms: at, source: "sessions_v2", level: 1,
    type, references: [], data,
  })
  send.push(event(1, "tool_snapshot", {
    turn_id: 1, tool_index: 0, ready: true,
    tool_call: { id: "call-1", function: {
      name: "TerminalRun", arguments: JSON.stringify({
        commands: ["sleep 60", "sleep 45"], pty: false,
      }),
    } },
  }, now - 3200))
  send.push(event(2, "terminal_started", {
    tool_call_id: "call-1", terminal_id: "term-native-1",
    command_index: 0, pty: false,
  }, now - 2500))
  const [row] = dispatcher.rows("conversation")
  if (!row) throw Error("Missing live terminal")
  expect(row.lifecycle.status).toBe("running")
  expect(row.payload.earlyFinishPendingResult).toBe(true)
  expect(row.payload.nativeCommands).toMatchObject([
    { index: 0, terminalId: "term-native-1", startedAtMs: now - 2500 },
    null,
  ])
  expect(dispatcher.ownsActiveTerminalRun("conversation", "send-1",
    "call-1", "term-native-1")).toBe(true)
  expect(dispatcher.ownsActiveTerminalRun("conversation", "send-1",
    "call-1", "term-other")).toBe(false)
})
