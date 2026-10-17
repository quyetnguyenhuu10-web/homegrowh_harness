import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { createToolStatusParser, stepLifecycle } from "../dist/tool_status.public.js"

const document = JSON.parse(readFileSync(new URL("../tool_status.json", import.meta.url), "utf8"))
const parser = createToolStatusParser(document)
const unwrapResult = content => parser.normalize(content)
const snapshot = (name = "read", args = { filePath: "src/a.ts" }, ready = true) => ({
  source: "sessions_v2", type: "tool_snapshot", data: { turn_id: 7, tool_index: 0, ready,
    tool_call: { id: "same-call", function: { name, arguments: JSON.stringify(args) } } },
})
const result = content => ({ source: "sessions_v2", type: "tool_result", data: {
  call_id: "same-call", result: { tool_call_id: "same-call", content },
} })
const failure = { source: "os", operation: "CreateProcessW", type: "system_error", message: "Denied",
  data: [{ code: 5, path: "secret.exe" }], causes: [{ source: "native", operation: "open", type: "native_error", message: "root", data: [42], causes: [] }] }

test("image parts survive result normalization and project browser sources for both image tools", () => {
  const src = "data:image/png;base64,iVBORw0KGgo="
  for (const [name, args, value] of [
    ["ComputerScreenshotWindow", { window: "1" }, { mime: "image/png", width: 1, height: 1 }],
    ["view_image", { path: "image.png" }, { kind: "image_asset", asset_id: "sha256:abc", mime_type: "image/png", size_bytes: 8 }],
  ]) {
    const content = [{ type: "input_text", text: JSON.stringify({ results: [{ ok: true, value, error: null }] }) },
      { type: "input_image", image_url: src }]
    const parsed = parser.parse(result(content))
    assert.equal(parsed.result.imageSrc, src)
    assert.equal(parser.normalize(content).imageSrc, src)
    const payload = parser.project(name, args, parsed.result).payload
    assert.equal(name === "view_image" ? payload.src : payload.image.src, src)
    assert.equal(payload.success, true)
  }
})

test("runtime parses the deployed rules and preserves exact uint64 owner IDs", () => {
  const event = snapshot()
  event.data.turn_id = "18446744073709551615"
  const parsed = parser.parse(event)
  assert.equal(parsed.turnId, "18446744073709551615")
  assert.equal(parsed.callId, "same-call")
  assert.deepEqual(parser.project("read", parsed.arguments).payload, { success: true, failureMessage: "", filePath: "src/a.ts", offset: 1, limit: 2000, output: "" })
  assert.equal(parser.parse({ ...event, source: "provider" }), null)
  assert.equal(parser.parse(snapshot("read", "partial", false)), null)
  assert.throws(() => parser.parse(snapshot("read", {})), e => e.type === "protocol_error")
  const broken = snapshot()
  broken.data.tool_call.function.arguments = "{"
  assert.throws(() => parser.parse(broken), e => e.causes[0].operation === "JSON.parse" && e.causes[0].data[0].payload === "{")
  assert.throws(() => parser.parse({ ...event, data: { ...event.data, turn_id: 2 ** 54 } }), e => e.type === "protocol_error")
})

test("result identity and structured root errors are preserved, never flattened", () => {
  const event = result([{ type: "input_image", image_url: "opaque" }, { type: "input_text", text: JSON.stringify({ results: [
    { ok: true, value: { output: "partial" } }, { ok: false, error: failure },
  ] }) }])
  const parsed = parser.parse(event)
  assert.equal(parsed.result.success, false)
  assert.deepEqual(parsed.result.error, failure)
  assert.equal(parsed.result.failureMessage, "Denied")
  event.data.result.tool_call_id = "other"
  assert.throws(() => parser.parse(event), e => e.message.includes("identity"))
  assert.throws(() => parser.parse(result([{ type: "input_image" }])), e => e.type === "protocol_error")
  assert.throws(() => unwrapResult('{"results":[{"ok":"yes"}]}'), e => e.type === "protocol_error")
  assert.deepEqual(unwrapResult("plain text").value, { output: "plain text" })
  assert.deepEqual(unwrapResult('{"ok":true,"value":{"output":"done"}}').value, { output: "done" })
  assert.deepEqual(unwrapResult('{"results":[{"ok":true,"value":{"value":{"output":"nested"},"error":null}}]}').value, { output: "nested" })
  const changed = structuredClone(document)
  changed.events.result.envelopes[0].entries = ["records"]
  changed.events.result.envelopes[0].when.path = ["records"]
  changed.events.result.envelopes[0].success = ["accepted"]
  changed.events.result.envelopes[0].value = ["payload"]
  assert.deepEqual(createToolStatusParser(changed).normalize('{"records":[{"accepted":true,"payload":{"output":"selected"}}]}').value, { output: "selected" })
})

test("recursive DSL objects, arrays, choices, decoders and named transforms run in production", () => {
  const success = { success: true, value: { title: "matches", output: "a.ts", metadata: { count: 1, truncated: false } }, error: null, failureMessage: "" }
  assert.deepEqual(parser.project("glob", { pattern: "*.ts", path: "src" }, success).payload.result,
    { title: "matches", output: "a.ts", metadata: { count: 1, truncated: false } })
  assert.deepEqual(parser.project("grep", { pattern: "a", include: "*.ts" }, success).payload.include, ["*.ts"])
  assert.equal(parser.project("ComputerLeftClickPoint", { window: 41, x: 2, y: 3 }, success).payload.target, "2, 3")
  assert.equal(parser.project("ComputerLeftClickPoint", { window: 41, x: 2, y: 3 }, success).payload.window, "41")
  assert.equal(parser.project("ComputerLeftClickPoint", { window: "41", point: { x: 2, y: 3 } }, success).payload.target, "2, 3")
  assert.equal(parser.project("ComputerLeftClickElement", { window: "41", element: { name: "Save", runtime_id: [1, 2] } }, success).payload.target, "Save")
  const scan = parser.normalize(JSON.stringify({ results: [{ ok: true, value: [{ window: "41", title: "Editor", process_id: 12, foreground: true, visible: true }], error: null }] }))
  assert.deepEqual(parser.project("ComputerScanWindows", {}, scan).payload.windows,
    [{ window: "41", title: "Editor", processId: 12, foreground: true, visible: true }])
  const info = { ...success, value: { elements: [{ index: 0, reference: { name: "Save", control_type: 7 }, enabled: true, offscreen: false }] } }
  assert.deepEqual(parser.project("ComputerListElements", {}, info).payload.elements,
    [{ index: 0, name: "Save", controlType: 7, enabled: true, offscreen: false }])
  const web = { ...success, value: { content: '{"action":"fetch","content":"ok"}' } }
  assert.equal(parser.project("web", { action: "fetch", url: "https://example.test" }, web).payload.result.action, "fetch")
  assert.equal(parser.project("TerminalRun", { command: "echo ok" }, { ...success, value: { terminal_id: "term-a", command_id: 1 } }).lifecycle, "terminal_command")
})

test("configuration rejects contradictory selectors and cannot be mutated after creation", () => {
  const bad = structuredClone(document)
  bad.tools.read.fields.filePath.path = ["elsewhere"]
  assert.throws(() => createToolStatusParser(bad), e => e.type === "protocol_error")
  const mutable = structuredClone(document)
  const fixed = createToolStatusParser(mutable)
  mutable.tools.read.fields.filePath.paths = [["wrong"]]
  assert.equal(fixed.project("read", { filePath: "a" }).payload.filePath, "a")
  assert.throws(() => fixed.project("unknown", {}), e => e.type === "protocol_error")
  const cyclic = {}; cyclic.self = cyclic
  assert.throws(() => createToolStatusParser(cyclic), e => e.type === "protocol_error" && e.data[0].api === "JSON.stringify")
})

test("terminal lifecycle ignores other owners and output, and accepts finish before result", () => {
  const native = { conversationId: "a", terminalId: "term-a", commandId: 1 }
  const row = { conversationId: "a", turnId: "7", callId: "call", kind: "terminal_command", phase: "running", native: null, delivered: [] }
  const resultEvent = { kind: "result", conversationId: "a", turnId: "7", callId: "call", native }
  assert.equal(stepLifecycle(row, resultEvent).phase, "running")
  assert.equal(stepLifecycle(row, { ...resultEvent, conversationId: "b" }), row)
  assert.equal(stepLifecycle(row, { kind: "output", native }), row)
  const delivered = stepLifecycle(row, { kind: "delivered", native })
  const finished = stepLifecycle(delivered, resultEvent)
  assert.equal(finished.phase, "completed")
  assert.equal(stepLifecycle(finished, { kind: "snapshot", conversationId: "a", turnId: "7", callId: "call", ready: true, valid: true }), finished)
  assert.equal(stepLifecycle(row, { kind: "creation_failed", conversationId: "a", turnId: "7", callId: "call" }).phase, "completed")
})
