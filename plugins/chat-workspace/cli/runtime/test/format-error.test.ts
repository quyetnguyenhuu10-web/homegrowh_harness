import { expect, test } from "bun:test"
import { formatHostError } from "../src/package/format-error.js"
import { formatHostBootstrapFailure } from "../src/package/host_chat.public.js"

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

test("CLI bootstrap uses canonical Public error normalization and retains nested causes", () => {
  const nested = { source: "native", operation: "open", type: "permission_denied",
    message: "Access refused", data: [{ code: 5 }], causes: [] }
  const result = JSON.parse(formatHostBootstrapFailure(new Error("Bootstrap rejected", { cause: nested })))
  expect(result).toMatchObject({
    source: "host_cli", operation: "boot", message: "Bootstrap rejected",
    causes: [nested],
  })
  expect(Object.keys(result).sort()).toEqual(["causes", "data", "message", "operation", "source", "type"])
})
