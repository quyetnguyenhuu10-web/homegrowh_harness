import { expect, test } from "bun:test"
import { formatHostError } from "../src/package/format-error.js"

test("structured session failure retains every HHError field and nested causes", () => {
  const error = {
    source: "sessions_v2", operation: "request", type: "dependency_error",
    message: "Provider request failed", data: [{ turn_id: 9n }],
    causes: [{
      source: "provider", operation: "compaction", type: "http_error",
      message: "Summary request failed", data: [{ status_code: 429, body: "rate limited" }], causes: [],
    }],
  }
  const output = formatHostError(error)
  expect(JSON.parse(output)).toEqual({
    ...error, data: [{ turn_id: "9" }],
  })
  expect(output).not.toContain("[object Object]")
})

test("error reporting survives normal exceptions and circular values", () => {
  const error = new Error("broken provider")
  expect(formatHostError(error)).toContain("broken provider")
  const circular: { child?: unknown } = {}
  circular.child = circular
  expect(formatHostError(circular)).toContain("[Circular reference]")
})
