import { expect, test } from "bun:test"
import { is_hh_error, normalize_error } from "@hh/error-contract"
import { buildContextPrompt } from "../src/lib/context-prompt-api.js"
import { sessionEventFailure as classifySessionFailure } from "../src/package/event-failure.js"
import { renderItemFromDatabaseEvent } from "../src/package/host_chat.public.js"
import { menuItems } from "../../tui/src/chat_container/menu_data.js"
import type { RuntimeEvent } from "../src/runtime.js"

const sessionEventFailure = (event: Parameters<typeof classifySessionFailure>[0]) =>
  classifySessionFailure(event, { isError: is_hh_error, normalizeError: normalize_error })

const native = {
  source: "account_sandbox",
  operation: "TerminateJobObject",
  type: "system_error",
  message: "Access denied",
  data: [{ api: "TerminateJobObject", code: 5, category: "win32" }],
  causes: [{
    source: "ipc", operation: "write", type: "system_error",
    message: "Underlying transport error", data: [{ code: 232 }], causes: [],
  }],
}

test("Host retains exact native HHError metadata and nested causes in Session events", () => {
  const event = {
    source: "sessions_v2", type: "terminal_failed", level: 4, data: { error: native },
  } as Parameters<typeof sessionEventFailure>[0]
  const result = sessionEventFailure(event)
  expect(result).toBe(native)
  expect(is_hh_error(result)).toBe(true)
  expect(result?.causes[0]?.data).toEqual([{ code: 232 }])
})

test("Tool results preserve six-field errors all the way into TUI render payload", () => {
  const call = { id: "tool-1", type: "function",
    function: { name: "TerminalKill", arguments: JSON.stringify({ terminalId: "term-fixture" }) } }
  const event = (type: string, data: Record<string, unknown>): RuntimeEvent => ({
    kind: "event", sequence: 1n, timestamp_ms: 1n,
    source: "sessions_v2", level: 2, type, references: [], data,
  })
  const calls = new Map<string, typeof call>()
  renderItemFromDatabaseEvent(event("tool_snapshot", { tool_call: call, ready: true }), calls)
  const row = renderItemFromDatabaseEvent(event("tool_result", {
    call_id: call.id,
    result: { content: JSON.stringify({ results: [{ ok: false, value: null, error: native }] }) },
  }), calls)
  expect(row?.type).toBe("tool")
  if (row?.type !== "tool") return
  expect(row.payload).toMatchObject({ success: false, error: native })
  expect(is_hh_error((row.payload as { error?: unknown }).error)).toBe(true)
})

test("Host and TUI validation failures use the same six-field schema", () => {
  let hostFailure: unknown
  try { buildContextPrompt({ guideToolPrompt: "" }) }
  catch (error) { hostFailure = error }
  expect(is_hh_error(hostFailure)).toBe(true)
  expect(hostFailure).toMatchObject({ source: "host_cli", operation: "build_context_prompt", type: "validation_error" })

  let tuiFailure: unknown
  try { menuItems({ models: [], accessOptions: [], activeModelId: "",
    contextUsageBuffer: { value: () => ({ used: 0, limit: 1 }), subscribe: () => () => {} },
  }) } catch (error) { tuiFailure = error }
  expect(is_hh_error(tuiFailure)).toBe(true)
  expect(tuiFailure).toMatchObject({ source: "tui", operation: "build_menu", type: "validation_error" })
})
