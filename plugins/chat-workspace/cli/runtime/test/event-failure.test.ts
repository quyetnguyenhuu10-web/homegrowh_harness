import { expect, test } from "bun:test"
import { is_hh_error, normalize_error } from "@hh/error-contract"
import { sessionEventFailure as classifySessionFailure } from "../src/package/event-failure.js"
import type { SessionEvent } from "../src/package/host_chat.public.js"

const sessionEventFailure = (event: SessionEvent) => classifySessionFailure(event,
  { isError: is_hh_error, normalizeError: normalize_error })

const event = (type: string, data: unknown, level = 2): SessionEvent => ({
  sequence: 1, timestamp_ms: 1, source: "provider", level, type, references: [], data,
})

test("native error is detected regardless of event type or severity and forwarded unchanged", () => {
  const native = {
    source: "provider", operation: "request", type: "network_error",
    message: "socket unavailable", data: [{ errno: 10061 }], causes: [],
  }
  expect(sessionEventFailure(event("request_finished", { error: native }))).toBe(native)
  expect(sessionEventFailure(event("still_running", { ok: true, error: null }))).toBeNull()
  expect(sessionEventFailure(event("request_finished", { phase: "request" }, 2))).toBeNull()
  expect(sessionEventFailure(event("request_finished", { phase: "request" }, 4))).toMatchObject({
    source: "provider", type: "event_failure", data: [{ payload: { phase: "request" } }],
  })
  expect(sessionEventFailure(event("session_failed", { reason: "broken" }, 2))).not.toBeNull()
  expect(sessionEventFailure(event("session_ended", { state: "error" }, 2))).not.toBeNull()
  expect(sessionEventFailure(event("action_done", { result: { status: "failed" } }, 2))).not.toBeNull()
  expect(sessionEventFailure(event("done", native))).toBe(native)
  expect(sessionEventFailure(event("done", { error: new Error("network reset") }))).toMatchObject({
    source: "provider", operation: "done", message: "network reset",
  })
})

test("embedded provider SSE and tool-result errors are recognized without misclassifying success", () => {
  const providerError = { message: "Too many requests", code: 429 }
  expect(sessionEventFailure(event("data", { phase: "request", raw: JSON.stringify({ error: providerError }) })))
    .toMatchObject({ source: "provider", operation: "data", message: "Too many requests", data: [{ code: 429, message: "Too many requests" }], causes: [] })
  const toolError = { message: "Permission denied", code: "EACCES" }
  const toolData = (ok: boolean) => ({
    result: {
      role: "tool",
      content: JSON.stringify({ results: [{ ok, error: ok ? null : toolError }] }),
    },
  })
  expect(sessionEventFailure(event("tool_result", toolData(false)))).toMatchObject({
    source: "provider", operation: "tool_result", message: "Permission denied",
    data: [{ code: "EACCES", message: "Permission denied" }], causes: [],
  })
  expect(sessionEventFailure(event("tool_result", toolData(true)))).toBeNull()
  expect(sessionEventFailure(event("data", { raw: "{invalid json" }))).toBeNull()
})
