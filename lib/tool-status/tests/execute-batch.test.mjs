import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { createToolStatusParser } from "../dist/tool_status.public.js"

const dsl = JSON.parse(readFileSync(new URL("../tool_status.json", import.meta.url), "utf8"))
const parser = createToolStatusParser(dsl)

test("Execute UI-only child events use existing native renderer without extra provider calls", () => {
  const parent = "provider-execute-1"
  const event = (index, tool, data) => ({
    source: "sessions_v2", type: "tool_batch_snapshot",
    data: { turn_id: 8, tool_index: 0, batch_parent_call_id: parent,
      batch_child_id: String(index), ready: true,
      tool_call: { id: `${parent}/child/${index}`,
        function: { name: tool, arguments: JSON.stringify(data) } } },
  })
  const first = parser.parse(event(0, "read", { reads: [{ filePath: "src/a.cpp" }] }))
  const second = parser.parse(event(1, "read", { reads: [{ filePath: "src/b.cpp" }] }))
  assert.equal(first.kind, "snapshot")
  assert.equal(second.kind, "snapshot")
  assert.notEqual(first.callId, second.callId)
  assert.equal(parser.project(first.name, first.arguments).renderer, "read")
  assert.equal(parser.project(second.name, second.arguments).renderer, "read")
  const result = {
    source: "sessions_v2", type: "tool_batch_result",
    data: { batch_parent_call_id: parent, batch_child_id: "0",
      call_id: first.callId,
      result: { tool_call_id: first.callId, content: JSON.stringify({
        results: [{ ok: true, error: null,
          value: { output: "file content" } }],
      }) } },
  }
  const projected = parser.parse(result)
  assert.equal(projected.callId, first.callId)
  assert.equal(projected.result.success, true)
  assert.equal(parser.project(first.name, first.arguments, projected.result).payload.output,
    "file content")
  const malformed = structuredClone(result)
  malformed.data.call_id = "unrelated-id"
  assert.throws(() => parser.parse(malformed), issue =>
    issue?.message === "Execute child event has invalid identity")
  assert.equal(parser.hasTool("Execute"), true,
    "New Execute snapshots can project UI-only reason metadata; children keep their renderer")
})

test("Execute provider wrapper never reaches the UI result decoder", () => {
  const aggregate = {
    results: [
      { id: "one", tool: "read", value: { output: "first" }, error: null },
      { id: "two", tool: "read", value: null,
        error: { source: "tool_runtime", operation: "read", type: "io_error",
          message: "Not found", data: [], causes: [] } },
    ],
    modelText: "[one] read\nfirst\n\n[two] read\nNot found",
  }
  const provider = {
    source: "sessions_v2", type: "tool_result",
    data: { tool_name: "Execute", call_id: "execute-provider", result: {
      tool_call_id: "execute-provider", content: JSON.stringify(aggregate),
    } },
  }
  assert.equal(parser.parse(provider), null)
  const withoutModelText = { ...aggregate }
  delete withoutModelText.modelText
  assert.equal(parser.parse({ ...provider, data: { ...provider.data,
    result: { ...provider.data.result, content: JSON.stringify(withoutModelText) },
  } }), null, "UI wrapper filtering must not depend on modelText")
  assert.equal(parser.parse({
    source: "sessions_v2", type: "tool_snapshot",
    data: { ready: true, turn_id: 1, tool_index: 0,
      tool_call: { id: "execute-provider",
        function: { name: "Execute", arguments: '{"calls":[]}' } } },
  }), null)
  assert.equal(parser.hasTool("Execute"), true)

  // Native transport envelopes retain strict ok:boolean validation.
  assert.deepEqual(parser.normalize(JSON.stringify({ results: [
    { ok: true, value: { output: "native" }, error: null },
  ] })).value, { output: "native" })
  assert.throws(() => parser.normalize('{"results":[{"ok":"yes"}]}'),
    issue => issue?.message === "Malformed results envelope")

  // Native child multimodal results are still decoded with their original
  // tool metadata and image parts, not the aggregate's modelText.
  const image = { type: "input_image", image_url: "opaque-image-value" }
  const withImage = parser.parse({ ...provider, type: "tool_batch_result", data: {
    batch_parent_call_id: "execute-provider", batch_child_id: "0",
    call_id: "execute-provider/child/0",
    result: { tool_call_id: "execute-provider/child/0", content: [
      { type: "input_text", text: JSON.stringify({
        results: [{ ok: true, value: { width: 5, height: 6 }, error: null }],
      }) }, image,
    ] },
  } })
  assert.deepEqual(withImage.result.value, { width: 5, height: 6 })
  assert.equal(withImage.result.imageSrc, image.image_url)
})

test("new Execute statusMessage snapshot projects metadata; legacy snapshots stay readable", () => {
  const snapshot = (args) => ({
    source: "sessions_v2", type: "tool_snapshot",
    data: { ready: true, turn_id: 11, tool_index: 0,
      tool_call: { id: "execute-reason-11", function: { name: "Execute", arguments: args } } },
  })
  const statusMessage = "Đang đọc hợp đồng <script>alert(1)</script> & đối chiếu."
  const parsed = parser.parse(snapshot(JSON.stringify({
    statusMessage, calls: [{ id: "a", tool: "read", data: {} }],
  })))
  assert.equal(parsed?.kind, "snapshot")
  assert.equal(parsed.name, "Execute")
  assert.equal(parsed.callId, "execute-reason-11")
  assert.deepEqual(parser.project(parsed.name, parsed.arguments), {
    renderer: "execute_reason", lifecycle: "ordinary", payload: { statusMessage },
  })
  const oldReason = parser.parse(snapshot(JSON.stringify({
    reason: "Legacy saved reason", calls: [{ id: "a", tool: "read", data: {} }],
  })))
  assert.equal(oldReason?.kind, "snapshot", "Previous persisted reason snapshots must remain readable")
  assert.deepEqual(parser.project(oldReason.name, oldReason.arguments).payload,
    { statusMessage: "Legacy saved reason" })
  assert.equal(parser.parse(snapshot('{"calls":[{"id":"a","tool":"read","data":{}}]}')), null,
    "A persisted Execute without a statusMessage/reason must use the old child-only presentation")
  assert.equal(parser.parse(snapshot('{"statusMessage":"   ","calls":[]}')), null)
  assert.equal(parser.parse(snapshot('{"statusMessage":42,"calls":[]}')), null)
  assert.equal(parser.parse(snapshot('{"statusMessage":"x"')), null,
    "Bad historical UI-only parent arguments must not discard previously accepted children")
})

test("SessionPermissions projects the original structured native result instead of modelText", () => {
  const callId = "execute-provider/child/0"
  const permission = {
    active_repository: "D:/workspace", network_access: "none", host_loopback: false,
    filesystem_access: "read_only", additional_writable_directories: ["D:/granted"],
    filesystem_overrides: [{ path: "D:/references", access: "read_only" }],
    modelText: "MODEL-ONLY-SENTINEL",
  }
  const snapshot = parser.parse({ source: "sessions_v2", type: "tool_batch_snapshot", data: {
    turn_id: 2, tool_index: 0, batch_parent_call_id: "execute-provider", batch_child_id: "0", ready: true,
    tool_call: { id: callId, function: { name: "SessionPermissions", arguments: "{}" } },
  } })
  assert.equal(snapshot?.name, "SessionPermissions")
  const pending = parser.project("SessionPermissions", {})
  assert.equal(pending.renderer, "SessionPermissions")
  assert.equal(pending.payload.result, null)
  const completed = parser.parse({ source: "sessions_v2", type: "tool_batch_result", data: {
    batch_parent_call_id: "execute-provider", batch_child_id: "0", call_id: callId,
    result: { tool_call_id: callId, content: JSON.stringify({ results: [
      { ok: true, error: null, value: permission },
    ] }) },
  } })
  assert.deepEqual(completed.result.value, permission)
  const projected = parser.project("SessionPermissions", {}, completed.result)
  assert.deepEqual(projected.payload.result, permission)
  assert.equal(projected.payload.success, true)
})
