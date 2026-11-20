import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { join } from "node:path"
import { createToolStatusParser, stepLifecycle } from "../dist/tool_status.public.js"

const root = fileURLToPath(new URL("../", import.meta.url))
const document = JSON.parse(readFileSync(join(root, "tool_status.json"), "utf8"))
const parser = createToolStatusParser(document)
const cases = []
const add = (op, fields) => cases.push({ op, ...fields })
const success = { success: true, value: { output: "✓ unicode\n", metadata: { count: 2, matches: 2 } }, error: null, failureMessage: "" }
const args = { path: "a.ts", filePath: "a.ts", pattern: "*.ts", command: "echo ok", todos: [], url: "https://example.test", query: "q", action: "search", content: "text", x: 12, y: 34, window: 5, include: "*.ts", images: [{ path: "a.png" }] }
const imageSrc = "data:image/png;base64,iVBORw0KGgo="
const executeAggregate = { results: [
  { id: "one", tool: "read", value: { output: "first" }, error: null },
  { id: "two", tool: "read", value: null, error: { source: "read",
    operation: "open", type: "io_error", message: "Missing", data: [], causes: [] } },
], modelText: '{"results":[{"id":"one"},{"id":"two"}]}' }
add("normalize", { content: JSON.stringify(executeAggregate) })
add("parse", { event: { source: "sessions_v2", type: "tool_result",
  data: { call_id: "parent-execute", result: {
    tool_call_id: "parent-execute", content: JSON.stringify(executeAggregate),
  } } } })
for (const image_url of [imageSrc, null, 42, ""]) {
  const content = [{ type: "input_text", text: '{"ok":true,"value":{"mime":"image/png","width":1,"height":1}}' },
    { type: "input_image", image_url }]
  add("normalize", { content })
  add("parse", { event: { source: "sessions_v2", type: "tool_result", data: { call_id: "image", result: { tool_call_id: "image", content } } } })
}
add("project", { name: "ComputerScreenshotWindow", arguments: { window: "1" }, result: {
  ...success, imageSrc, value: { mime: "image/png", width: 1, height: 1 } } })
add("project", { name: "view_image", arguments: { images: [{ path: "a.png" }] }, result: {
  ...success, imageSrc, images: [{ src: imageSrc }], value: { images: [{ index: 0, path: "a.png" }] } } })
add("normalize", { content: [{ type: "input_text", text: '{"images":[{"index":0,"path":"a.png"},{"index":1,"path":"b.png"}]}' },
  { type: "input_image", image_url: imageSrc }, { type: "input_image", image_url: imageSrc }] })
for (const name of Object.keys(document.tools)) {
  add("project", { name, arguments: args })
  let value = success.value
  if (name === "ComputerScreenshotWindow") value = { mime: "image/png", width: 4, height: 5 }
  if (name === "ComputerListElements" || name === "ComputerGetWindow") value = { elements: [{ index: 0, reference: { name: "Save", control_type: 3 }, enabled: true }] }
  if (name === "web" || name === "webfetch") value = { action: "search", results: [] }
  add("project", { name, arguments: args, result: { ...success, value } })
  add("project", { name, arguments: args, result: { success: false, value: null, error: { message: "root" }, failureMessage: "root" } })
}
for (const content of ["plain text", "", '{"output":"literal"}', '{"ok":true,"value":{"output":"x"}}',
  '{"results":[]}', '{"results":[{"ok":true,"value":null}]}',
  '{"results":[{"ok":true,"value":{"output":"partial"}},{"ok":false,"error":{"source":"native","message":"root","data":[1],"causes":[{"message":"nested"}]}}]}',
  '{"results":[{"ok":"wrong"}]}', "123", "null", [ { type: "input_image" }, { type: "input_text", text: "hello" } ], [{ type: "input_image" }]]) add("normalize", { content })
for (const content of ['{"results":[{"ok":true,"value":{"value":{"output":"nested"},"error":null}}]}',
  '{"value":null,"error":{"message":"root","causes":[{"data":[1]}]}}', '"JSON text"']) add("normalize", { content })
const nativeWindows = [{ window: "41", title: "Editor", process_id: 12, foreground: true, visible: true }]
add("normalize", { content: JSON.stringify({ results: [{ ok: true, value: nativeWindows, error: null }] }) })
add("project", { name: "ComputerScanWindows", arguments: {}, result: { ...success, value: nativeWindows } })
add("project", { name: "ComputerLeftClickPoint", arguments: { window: "41", point: { x: 2, y: 3 } }, result: success })
add("project", { name: "ComputerLeftClickElement", arguments: { window: "41", element: { name: "Save", runtime_id: [1, 2] } }, result: success })
const snap = { source: "sessions_v2", type: "tool_snapshot", data: { turn_id: "18446744073709551615", tool_index: 0, ready: true,
  tool_call: { id: "read", function: { name: "read", arguments: '{"path":"a.ts"}' } } } }
add("parse", { event: snap })
add("parse", { event: { ...snap, data: { ...snap.data, tool_call: { id: "loader", type: "function", function: { name: "LoadTool", arguments: '{"group":"files"}' } } } } })
add("parse", { event: { ...snap, source: "provider" } })
add("parse", { event: { ...snap, data: { ...snap.data, ready: false } } })
add("parse", { event: { ...snap, data: { ...snap.data, tool_call: { id: "read", function: { name: "read", arguments: "{}" } } } } })
add("parse", { event: { source: "sessions_v2", type: "tool_result", data: { call_id: "r", result: { tool_call_id: "r", content: '{"ok":true,"value":{"output":"x"}}' } } } })
add("parse", { event: { source: "sessions_v2", type: "tool_result", data: { call_id: "r", result: { tool_call_id: "wrong", content: "{}" } } } })

let seed = 42
const random = n => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n }
for (let i = 0; i < 300; i++) {
  const native = { conversationId: random(2) ? "a" : "b", terminalId: `term-${random(2)}`, commandId: random(3) + 1 }
  const row = { conversationId: "a", turnId: "7", callId: "call", kind: random(2) ? "ordinary" : "terminal_command",
    phase: ["pending", "running", "completed"][random(3)], native: random(2) ? native : null, delivered: random(2) ? [native] : [] }
  const kind = ["snapshot", "result", "creation_failed", "output", "delivered"][random(5)]
  const event = kind === "output" || kind === "delivered" ? { kind, native } : {
    kind, conversationId: random(2) ? "a" : "b", turnId: random(2) ? "7" : "8", callId: random(2) ? "call" : "other",
    ...(kind === "snapshot" ? { ready: !!random(2), valid: !!random(2) } : kind === "result" ? { native: random(2) ? native : null } : {}),
  }
  add("step", { row, event })
}
const actual = cases.map(c => {
  try {
    const value = c.op === "parse" ? parser.parse(c.event) : c.op === "normalize" ? parser.normalize(c.content)
      : c.op === "project" ? parser.project(c.name, c.arguments, c.result, c.history) : stepLifecycle(c.row, c.event)
    return { ok: true, value }
  } catch { return { ok: false } }
})
const lean = process.env.HH_LEAN_EXE ?? "lean"
const options = { cwd: root, encoding: "utf8", env: { ...process.env, LEAN_PATH: root }, maxBuffer: 8 * 1024 * 1024, timeout: 120000 }
const proofOutput = execFileSync(lean, ["-o", "Proofs.olean", "Proofs.lean"], options)
assert.doesNotMatch(proofOutput, /sorryAx|declaration uses .sorry|Lean\.ofReduceBool/)
const temp = mkdtempSync(join(tmpdir(), "hh-tool-lean-"))
try {
  const fixture = join(temp, "cases.json")
  writeFileSync(fixture, JSON.stringify(cases))
  const output = execFileSync(lean, ["--run", "Reference.lean", join(root, "tool_status.json"), fixture], options)
  assert.doesNotMatch(output, /sorryAx|declaration uses .sorry|Lean\.ofReduceBool/)
  const expected = JSON.parse(output.trim().split(/\r?\n/).at(-1))
  for (let i = 0; i < cases.length; i++) assert.deepEqual(actual[i], expected[i], `Lean/runtime mismatch at ${i}: ${JSON.stringify(cases[i])}`)
  console.log(`PASS Lean kernel audit and ${cases.length} runtime/reference differential cases`)
} finally { rmSync(temp, { recursive: true, force: true }) }
