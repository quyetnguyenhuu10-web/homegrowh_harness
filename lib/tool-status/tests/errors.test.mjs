import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createToolStatusParser } from "../dist/tool_status.public.js"

const document = JSON.parse(readFileSync(new URL("../dist/tool_status.json", import.meta.url), "utf8"))
const fields = ["causes", "data", "message", "operation", "source", "type"]
function envelope(error) {
  assert.deepEqual(Object.keys(error).sort(), fields)
  assert.ok(typeof error.source === "string" && typeof error.operation === "string")
  assert.ok(typeof error.type === "string" && typeof error.message === "string")
  assert.ok(Array.isArray(error.data) && Array.isArray(error.causes))
  for (const cause of error.causes) envelope(cause)
}
const caught = action => { try { action() } catch (error) { envelope(error); return error } assert.fail("Expected failure") }

test("JSON syntax errors keep their original payload, exception metadata and six-field cause", () => {
  const parser = createToolStatusParser(document)
  const error = caught(() => parser.parse({ source: "sessions_v2", type: "tool_snapshot", data: {
    turn_id: 7, tool_index: 0, ready: true,
    tool_call: { id: "call", function: { name: "read", arguments: "{" } },
  } }))
  assert.equal(error.source, "desktop_tool_status")
  assert.equal(error.operation, "parse")
  assert.equal(error.type, "protocol_error")
  assert.equal(error.message, "Invalid JSON arguments")
  const cause = error.causes[0]
  assert.equal(cause.operation, "JSON.parse")
  assert.equal(cause.type, "syntax_error")
  assert.deepEqual(cause.data[0], { api: "JSON.parse", payload: "{" })
  assert.equal(cause.data[1].name, "SyntaxError")
  assert.ok(typeof cause.data[1].stack === "string")
  assert.match(cause.message, /JSON|property|Expected/)
})

test("serialization forwards existing structured errors by reference, including deep root context", () => {
  const original = { source: "native", operation: "open", type: "system_error", message: "denied",
    data: [{ code: 5, api: "CreateFileW", path: "original" }],
    causes: [{ source: "os", operation: "open", type: "io_error", message: "root", data: [42], causes: [] }] }
  const error = caught(() => createToolStatusParser({ toJSON() { throw original } }))
  assert.equal(error.message, "DSL is not a JSON document")
  assert.deepEqual(error.data, [{ api: "JSON.stringify" }])
  assert.equal(error.causes[0], original)
})

test("native metadata, nested causes, aggregate failures and non-JSON values are not flattened", () => {
  const root = { source: "native", operation: "write", type: "io_error", message: "root", data: [5], causes: [] }
  const native = Object.assign(new Error("filesystem denied", { cause: root }), { errno: -13, syscall: "open", path: "a.ts", bytes: 4n })
  Object.defineProperty(native, "hidden", { value: { offset: 3n } })
  const error = caught(() => createToolStatusParser({ toJSON() { throw native } })).causes[0]
  assert.equal(error.type, "system_error")
  assert.equal(error.message, native.message)
  assert.equal(error.causes[0], root)
  assert.equal(error.data[0].path, "a.ts")
  assert.equal(error.data[0].errno, -13)
  assert.deepEqual(error.data[0].bytes, { value_type: "bigint", value: "4" })
  assert.deepEqual(error.data[0].hidden, { offset: { value_type: "bigint", value: "3" } })
  assert.ok(typeof error.data[0].stack === "string")
  assert.doesNotThrow(() => JSON.stringify(error))
  const aggregate = caught(() => createToolStatusParser({ toJSON() { throw new AggregateError([native, root], "multiple") } })).causes[0]
  assert.equal(aggregate.type, "aggregate_error")
  assert.equal(aggregate.causes.length, 2)
  assert.equal(aggregate.causes[1], root)
})

test("uninspectable and self-throwing proxy metadata terminates with a structured error", () => {
  const original = { source: "os", operation: "inspect", type: "system_error", message: "denied", data: [5], causes: [] }
  const proxy = new Proxy({}, { ownKeys() { throw original } })
  const captured = caught(() => createToolStatusParser({ toJSON() { throw proxy } })).causes[0]
  assert.equal(captured.causes[0], original)
  let recursive
  recursive = new Proxy({}, { getPrototypeOf() { throw recursive } })
  const cycle = caught(() => createToolStatusParser({ toJSON() { throw recursive } })).causes[0]
  assert.deepEqual(cycle.data, [{ value_type: "object", api: "capture_error_metadata" }, { field: "metadata", $ref: "$" }])
  assert.doesNotThrow(() => JSON.stringify(cycle))
})

test("cycles and accessors in thrown values cannot lose the root failure or run diagnostic getters", () => {
  let invoked = false
  const root = new Error("cyclic")
  root.cause = root
  root.details = {}; root.details.self = root.details
  Object.defineProperty(root, "private", { get() { invoked = true; throw Error("must not run") } })
  const error = caught(() => createToolStatusParser({ toJSON() { throw root } })).causes[0]
  assert.equal(error.message, "cyclic")
  assert.equal(invoked, false)
  assert.deepEqual(error.data[0].details.self, { $ref: "$" })
  assert.equal(error.data[0].private.value_type, "accessor")
  assert.deepEqual(error.data[1], { field: "cause", $ref: "$" })
  assert.doesNotThrow(() => JSON.stringify(error))
  for (const value of [undefined, null, 1n, Symbol("metadata"), new Set([1n]), new Map([["offset", 2n]])]) {
    const captured = caught(() => createToolStatusParser({ toJSON() { throw value } }))
    assert.equal(captured.causes.length, 1)
    assert.doesNotThrow(() => JSON.stringify(captured))
  }
})
