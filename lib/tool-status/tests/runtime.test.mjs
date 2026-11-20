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

test("write projects ordered writes and preserves each successful index after partial failure", () => {
  const writes = [
    { filePath: "src/a.ts", content: "one" },
    { filePath: "src/b.ts", content: "two" },
    { filePath: "src/a.ts", content: "three" },
  ]
  const pending = parser.project("write", { writes }).payload
  assert.deepEqual(pending.writes, writes)
  const success = writes.map(({ filePath }) => ({ filePath, ok: true }))
  const completed = parser.project("write", { writes }, {
    success: true, value: { results: success }, error: null, failureMessage: "",
  }).payload
  assert.deepEqual(completed.results, success)
  assert.deepEqual(completed.writes, writes)
  const successes = [0, 2].map(index => ({ index, result: success[index] }))
  const error = { source: "tool_runtime", operation: "invoke", type: "dependency_error",
    message: "Tool result entry failed",
    data: [{ successful_results: successes, failed_result_indexes: [1] }],
    causes: [{ source: "write", operation: "write", type: "io_error",
      message: "denied", data: [{ filePath: writes[1].filePath }], causes: [] }] }
  const wire = JSON.stringify({ results: [{ ok: false, value: null, error }] })
  const parsed = parser.parse(result(wire))
  assert.equal(parsed.result.success, false)
  const failed = parser.project("write", { writes }, parsed.result).payload
  assert.equal(failed.success, false)
  assert.deepEqual(failed.successfulWrites, successes)
  assert.deepEqual(failed.writes, writes)
  assert.equal(failed.results, undefined)
})

test("edit_file projects ordered batch items and per-path native results", () => {
  const edits = [
    { path: "src/a.ts", old_content: "one", new_content: "two" },
    { path: "src/a.ts", old_content: "two", new_content: "three" },
    { path: "src/b.ts", old_content: "foo", new_content: "bar" },
  ]
  const pending = parser.project("edit_file", { edits }).payload
  assert.deepEqual(pending.edits, edits.map(({ path, old_content, new_content }) => ({
    path, oldContent: old_content, newContent: new_content,
  })))
  const nativeResults = edits.map(({ path }) => ({ path, ok: true, note: "none", replace_attempted: true }))
  const complete = parser.project("edit_file", { edits }, {
    success: true, error: null, failureMessage: "", value: { results: nativeResults },
  }).payload
  assert.deepEqual(complete.results, nativeResults)
  assert.deepEqual(complete.edits, pending.edits)
})

test("edit_file retains successful indexes when a later native batch edit fails", () => {
  const edits = [
    { path: "src/a.ts", old_content: "one", new_content: "two" },
    { path: "src/b.ts", old_content: "not-present", new_content: "bad" },
    { path: "src/a.ts", old_content: "two", new_content: "three" },
  ]
  const successfulResults = [
    { index: 0, result: { path: "src/a.ts", ok: true, note: "none" } },
    { index: 2, result: { path: "src/a.ts", ok: true, note: "none" } },
  ]
  const error = { source: "tool_runtime", operation: "invoke", type: "dependency_error",
    message: "Tool result entry failed",
    data: [{ successful_results: successfulResults, failed_result_indexes: [1] }],
    causes: [{ source: "edit_file", operation: "edit", type: "edit_rejected",
      message: "old_data_not_found", data: [{ path: "src/b.ts" }], causes: [] }] }
  const wire = JSON.stringify({ results: [{ ok: false, value: null, error }] })
  const parsed = parser.parse(result(wire))
  assert.equal(parsed.result.success, false)
  assert.deepEqual(parsed.result.error, error)
  const projected = parser.project("edit_file", { edits }, parsed.result).payload
  assert.equal(projected.success, false)
  assert.equal(projected.results, undefined)
  assert.deepEqual(projected.successfulEdits, successfulResults)
  assert.deepEqual(projected.edits.map(item => item.path), edits.map(item => item.path))
  const allFailed = parser.project("edit_file", { edits }, {
    success: false, value: null, error: { ...error, data: [] }, failureMessage: "failed",
  }).payload
  assert.equal(allFailed.successfulEdits, undefined)
})

test("RequestWorkspaceAccess keeps its exact path and projects a native approved or denied decision", () => {
  const absolute = "D:\\workspaces\\other"
  const pending = parser.parse(snapshot("RequestWorkspaceAccess", { path: absolute, reason: "Update project" }))
  assert.equal(pending.name, "RequestWorkspaceAccess")
  assert.deepEqual(parser.project(pending.name, pending.arguments).payload, {
    success: true, failureMessage: "", path: absolute, reason: "Update project",
  })
  for (const status of ["approved", "denied"]) {
    const done = parser.parse(result(JSON.stringify({ status, access: "read_write", path: absolute })))
    assert.equal(done.result.value.status, status)
    const row = parser.project(pending.name, pending.arguments, done.result)
    assert.equal(row.renderer, "RequestWorkspaceAccess")
    assert.equal(row.payload.path, absolute)
    assert.equal(row.payload.decision, status)
  }
})

test("Extension tools project real provider calls and the deploy permission result", () => {
  for (const install of [true, false]) {
    const params = { extensionId: "new-extension", install }
    const pending = parser.parse(snapshot("ExtensionDeploy", params))
    assert.equal(pending.name, "ExtensionDeploy")
    const projection = parser.project(pending.name, pending.arguments)
    assert.deepEqual(projection.payload, { extensionId: params.extensionId, install,
      success: true, failureMessage: "" })
    const denied = parser.parse(result(JSON.stringify({
      results: [{ ok: true, value: { status: "denied", published: false, installed: false }, error: null }],
    })))
    const completed = parser.project(pending.name, pending.arguments, denied.result)
    assert.equal(completed.payload.decision, "denied")
    assert.equal(completed.payload.install, install)
    assert.deepEqual(completed.payload.hostResult,
      { status: "denied", published: false, installed: false })
    const approved = parser.parse(result(JSON.stringify({
      results: [{ ok: true, value: {
        extensionId: "new-extension", published: true, installed: install,
        entries: [{ id: "new-extension", installed: install, logicMode: "embedded" }],
      }, error: null }],
    })))
    const ready = parser.project(pending.name, pending.arguments, approved.result)
    assert.equal(ready.payload.hostResult.published, true)
    assert.equal(ready.payload.hostResult.entries[0].id, "new-extension")
  }
  const listed = parser.parse(snapshot("ExtensionList", {}))
  assert.equal(listed.name, "ExtensionList")
  assert.deepEqual(parser.project(listed.name, listed.arguments).payload,
    { success: true, failureMessage: "" })
  const available = [{ id: "existing-extension", installed: true, logicMode: "process" }]
  const listedResult = parser.parse(result(JSON.stringify({
    results: [{ ok: true, value: available, error: null }],
  })))
  assert.deepEqual(parser.project(listed.name, listed.arguments, listedResult.result).payload.hostResult,
    available, "ExtensionList must preserve the complete Host catalog array")
  const opening = parser.parse(snapshot("ExtensionOpen", { extensionId: "existing-extension" }))
  assert.equal(opening.name, "ExtensionOpen")
  const openedResult = parser.parse(result(JSON.stringify({
    results: [{ ok: true, value: { extensionId: "existing-extension", opened: true }, error: null }],
  })))
  assert.deepEqual(parser.project(opening.name, opening.arguments, openedResult.result).payload.hostResult,
    { extensionId: "existing-extension", opened: true })
  const failedResult = parser.parse(result(JSON.stringify({
    results: [{ ok: false, value: null, error: { source: "desktop", operation: "open",
      type: "dependency_error", message: "Unable to mount panel", data: [], causes: [] } }],
  })))
  const failed = parser.project(opening.name, opening.arguments, failedResult.result).payload
  assert.equal(failed.success, false)
  assert.equal(failed.failureMessage, "Unable to mount panel")
  assert.equal(failed.hostResult, undefined)
  assert.equal(failed.hostError.source, "desktop")
  assert.equal(failed.hostError.message, "Unable to mount panel")
})

test("MCP origin drives a dynamic renderer through snapshot and result, without alias guessing", () => {
  const origin = { kind: "mcp", server_id: "github", server_name: "GitHub MCP", generation: "g1", tool_name: "search" }
  const tool = snapshot("mcp_abcdef_search", { query: "issue" })
  tool.data.origin = origin
  const parsed = parser.parse(tool)
  assert.deepEqual(parsed.origin, origin)
  assert.equal(parser.hasTool(parsed.name, parsed.origin), true)
  assert.equal(parser.hasTool(parsed.name), false)
  assert.deepEqual(parser.project(parsed.name, parsed.arguments, undefined, undefined, parsed.origin), {
    renderer: "mcp", lifecycle: "ordinary", payload: { mcpName: "GitHub MCP", rawResult: null },
  })
  const originalJson = '{"results":[{"ok":true,"value":{"issues":[{"id":12}]},"error":null}]}'
  const native = result(originalJson)
  native.data.origin = origin
  const done = parser.parse(native)
  assert.deepEqual(done.origin, origin)
  const completed = parser.project(parsed.name, parsed.arguments, done.result, undefined, done.origin)
  assert.equal(completed.renderer, "mcp")
  assert.equal(completed.payload.rawResult, originalJson, "MCP result must not unwrap its JSON envelope")
  assert.deepEqual(done.result.value, { issues: [{ id: 12 }] }, "Standard result normalization stays available")
  const failedJson = '{"results":[{"ok":false,"value":null,"error":{"message":"denied","data":[5]}}]}'
  const failed = result(failedJson)
  failed.data.origin = origin
  const parsedFailure = parser.parse(failed)
  assert.equal(parsedFailure.result.success, false)
  assert.equal(parser.project(parsed.name, parsed.arguments, parsedFailure.result, undefined, origin)
    .payload.rawResult, failedJson, "Failed MCP calls also retain their exact JSON")
  const manager = { kind: "mcp", role: "manager", tool_name: "ListMcp" }
  const listed = parser.parse({ ...tool, data: { ...tool.data,
    origin: manager, tool_call: { id: "list", function: { name: "ListMcp", arguments: "{}" } } } })
  assert.deepEqual(parser.project(listed.name, listed.arguments, undefined, undefined, listed.origin).payload,
    { mcpName: "ListMcp", rawResult: null })
  const collision = parser.project("read", { filePath: "ignored.ts" }, undefined, undefined, origin)
  assert.equal(collision.renderer, "mcp", "A metadata-marked MCP call must not use a built-in renderer")
  assert.throws(() => parser.parse({ ...tool, data: { ...tool.data,
    origin: { kind: "mcp", server_id: "github", tool_name: "search" } } }),
  error => error.message === "Incomplete MCP server identity")
  assert.throws(() => parser.parse({ ...tool, data: { ...tool.data,
    origin: { kind: "mcp", server_id: "github", generation: "g1", tool_name: "search" } } }),
  error => error.message === "Incomplete MCP server identity", "MCP display name cannot silently fall back to its ID")
})

test("image parts survive normalization and project all requested view_image thumbnails", () => {
  const sources = [1, 2, 3, 4, 5, 6].map(n => `data:image/png;base64,${n}AAA`)
  const requests = sources.map((_, n) => ({ path: `image-${n}.png` }))
  const metadata = { images: requests.map((request, index) => ({ index, ...request,
    mime_type: "image/png", width: 1, height: 1 })) }
  const content = [{ type: "input_text", text: JSON.stringify(metadata) },
    ...sources.map(image_url => ({ type: "input_image", image_url }))]
  const parsed = parser.parse(result(content))
  const images = sources.map(src => ({ src }))
  assert.deepEqual(parsed.result.images, images)
  assert.deepEqual(parser.normalize(content).images, images)
  const payload = parser.project("view_image", { images: requests }, parsed.result).payload
  assert.deepEqual(payload.requestedImages, requests)
  assert.deepEqual(payload.images, images)
  assert.deepEqual(parser.project("view_image", { images: [requests[0]] }).payload.requestedImages, [requests[0]])
  const screenshot = [{ type: "input_text", text: JSON.stringify({ ok: true,
    value: { mime: "image/png", width: 1, height: 1 } }) }, content[1]]
  const screen = parser.parse(result(screenshot))
  assert.equal(screen.result.imageSrc, sources[0])
  assert.equal(parser.project("ComputerScreenshotWindow", { window: "1" }, screen.result).payload.image.src, sources[0])
})

test("runtime parses the deployed rules and preserves exact uint64 owner IDs", () => {
  const event = snapshot()
  event.data.turn_id = "18446744073709551615"
  const parsed = parser.parse(event)
  assert.equal(parsed.turnId, "18446744073709551615")
  assert.equal(parsed.callId, "same-call")
  assert.deepEqual(parser.project("read", parsed.arguments).payload, {
    success: true, failureMessage: "", reads: [], filePath: "src/a.ts", offset: 1,
    limit: 2000, output: "",
  })
  assert.equal(parser.parse({ ...event, source: "provider" }), null)
  assert.equal(parser.parse(snapshot("read", "partial", false)), null)
  assert.throws(() => parser.parse(snapshot("read", { reads: [{}] })),
    e => e.type === "protocol_error")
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
  const transport = changed.events.result.envelopes.find(rule =>
    rule.policy === "any_failure_else_first_nonnull_object_value")
  transport.entries = ["records"]
  transport.when.path = ["records"]
  transport.success = ["accepted"]
  transport.value = ["payload"]
  assert.deepEqual(createToolStatusParser(changed).normalize('{"records":[{"accepted":true,"payload":{"output":"selected"}}]}').value, { output: "selected" })
})

test("Web Search results are domain data, not a second tool results envelope", () => {
  for (const hits of [
    [{ title: "Documentation", url: "https://example.test/docs", snippet: "Reference", engine: "bing" }],
    [],
  ]) {
    const search = { action: "search", query: "API docs", engine: "bing", engines: ["bing"], results: hits }
    const content = JSON.stringify({ version: 1, tool: "web", call_id: "same-call",
      results: [{ ok: true, value: search, error: null }] })
    const parsed = parser.parse(result(content))
    assert.equal(parsed.kind, "result")
    assert.equal(parsed.result.success, true)
    assert.deepEqual(parsed.result.value, search)
    const projected = parser.project("web", { action: "search", query: "API docs" }, parsed.result)
    assert.deepEqual(projected.payload.result, search)
  }
  assert.throws(() => parser.parse(result('{"results":[{"value":{"action":"search","results":[]}}]}')),
    e => e.type === "protocol_error" && e.message === "Malformed results envelope")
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

test("TerminalRun DSL projects independent native terminal IDs and TerminalManager statuses", () => {
  const commands = [
    { terminalId: "term-one", commandId: 1, logPath: "db/terminal_logs/term-one/000001.log", status: "completed" },
    { terminalId: "term-two", commandId: 1, logPath: "db/terminal_logs/term-two/000001.log", status: "running" },
  ]
  const run = parser.project("TerminalRun", { commands: ["echo one", "echo two"] }, {
    success: true, failureMessage: "", error: null, value: { batch: true, commands },
  })
  // CONTRACT.md: one process per terminalId; commandId is not a UI identity.
  // Old persisted records may still contain it, but the DSL must not project it.
  assert.deepEqual(run.payload.nativeCommands, commands.map(({ terminalId, logPath, status }) => ({ terminalId, logPath, status })))
  assert.ok(run.payload.nativeCommands.every(command => !Object.hasOwn(command, "commandId")))
  // Pending snapshots have no native value: do not invent terminal identities.
  assert.equal(parser.project("TerminalRun", { commands: ["echo one"] }).payload.nativeCommands, undefined)
  const states = commands.map(({ terminalId, status, logPath }) =>
    ({ terminalId, status, logPath, running: status === "running", exitCode: null }))
  const manager = parser.project("TerminalManager", {}, {
    success: true, failureMessage: "", error: null, value: { terminals: states },
  })
  assert.deepEqual(manager.payload.terminalStates, states)
})

test("TerminalInput is a real DSL tool with an ordinary queued-input receipt", () => {
  assert.equal(parser.hasTool("TerminalInput"), true)
  const args = { terminalId: "term-existing", text: "continue\n" }
  const pending = parser.project("TerminalInput", args)
  assert.equal(pending.renderer, "TerminalInput")
  assert.equal(pending.lifecycle, "ordinary")
  assert.equal(pending.payload.action, "input")
  assert.deepEqual(pending.payload.arguments, args)
  assert.equal(pending.payload.stream, undefined, "stdin does not read PTY output")
  const completed = parser.project("TerminalInput", args, {
    success: true, failureMessage: "", error: null,
    value: { action: "input", terminalId: "term-existing", status: "queued", queuedBytes: 9 },
  })
  assert.equal(completed.lifecycle, "ordinary")
  assert.equal(completed.payload.action, "input")
  assert.equal(completed.payload.result.queuedBytes, 9)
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
