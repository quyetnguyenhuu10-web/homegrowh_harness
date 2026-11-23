import { test, expect } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createFileUndoOwner } from "../src/backend/file_undo.shared_leaf.ts"
import { createFileChangeLedger, planInverseEdits, applyUndoResult } from "@hh/file-change-ledger"
import { is_hh_error, normalize_error } from "@hh/error-contract"

const { createFileChangeRecorder, undoFileChanges, confirmFileUndo } = createFileUndoOwner({
  createFileChangeLedger, planInverseEdits, applyUndoResult, is_hh_error, normalize_error,
})

const native = resolve(import.meta.dir, "../../../executable/homegrowth_harness.exe")

async function fixture(name: string, after: string) {
  const directory = await mkdtemp(join(tmpdir(), "hh-file-undo-"))
  const workspace = join(directory, "workspace")
  const { mkdir } = await import("node:fs/promises")
  await mkdir(workspace)
  const file = join(workspace, name)
  const before = "before unique marker"
  await writeFile(file, after)
  const recorder = createFileChangeRecorder("conversation_test", "send_test", workspace)
  const call = { id: "child_1", function: { name: "edit_file",
    arguments: JSON.stringify({ edits: [{ path: file, old_content: before, new_content: "after unique marker" }] }) } }
  recorder.observe({ source: "sessions_v2", type: "tool_batch_snapshot", data: { tool_call: call } })
  recorder.observe({ source: "sessions_v2", type: "tool_batch_result", data: {
    call_id: "child_1", result: { content: JSON.stringify({
      ok: true, results: [{ path: file, ok: true, note: "none", error: null, replace_attempted: true }],
    }) },
  } })
  const row = await recorder.finish(directory)
  expect(row?.type).toBe("file_changes")
  expect(row?.files.map(item => item.path)).toEqual([name])
  return { directory, workspace, file, before, row }
}


test("Agent SendMessage's tool-send SHA256 ID is preserved in undo metadata but mapped to a Windows-safe storage path", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-agent-tool-send-undo-"))
  const workspace = join(directory, "repo")
  const { mkdir } = await import("node:fs/promises")
  await mkdir(workspace)
  const filename = "delegated-edit.cpp"
  const path = join(workspace, filename)
  const sendId = "tool-send:" + "a".repeat(64)
  await writeFile(path, "AFTER_REAL_EDIT")
  try {
    const recorder = createFileChangeRecorder("agent_receiver", sendId, workspace)
    const callId = "agent-file-edit"
    recorder.observe({ source: "sessions_v2", type: "tool_batch_snapshot", data: {
      tool_call: { id: callId, function: { name: "edit_file", arguments: JSON.stringify({
        edits: [{ path, old_content: "BEFORE_REAL_EDIT", new_content: "AFTER_REAL_EDIT" }],
      }) } },
    } })
    recorder.observe({ source: "sessions_v2", type: "tool_batch_result", data: {
      call_id: callId, result: { content: JSON.stringify({
        results: [{ path, ok: true, error: null, note: "none", replace_attempted: true }],
      }) },
    } })
    const first = await recorder.finish(directory)
    expect(first).toMatchObject({ conversationId: "agent_receiver", sendId, type: "file_changes" })
    const manifestPath = join(directory, "undo", "tool-send", "a".repeat(64), "manifest.json")
    const persisted = JSON.parse(await readFile(manifestPath, "utf8"))
    expect(persisted.sendId).toBe(sendId)
    expect(persisted.repository).toBe(workspace)
    expect(persisted.edits).toHaveLength(1)
    const restored = await undoFileChanges({
      directory, conversationId: "agent_receiver", sendId,
      repository: workspace, executable: native,
      onStart: async row => { expect(row.sendId).toBe(sendId) },
      onResult: async row => { expect(row.sendId).toBe(sendId) },
      onComplete: async row => { expect(row.sendId).toBe(sendId) },
    })
    expect(restored.undo.status).toBe("settled")
    expect(restored.undo.remaining).toBe(0)
    expect(await readFile(path, "utf8")).toBe("BEFORE_REAL_EDIT")
    const confirmed = await confirmFileUndo(directory, "agent_receiver", sendId, workspace)
    expect(confirmed.undo.status).toBe("completed")
    const attempt = confirmed.undo.attempts.at(-1)!
    const persistedAttempt = JSON.parse(await readFile(join(directory, "undo", "tool-send",
      "a".repeat(64), "history", attempt.id, "state.json"), "utf8"))
    expect(persistedAttempt.id).toBe(attempt.id)
    // A real (non-synthetic) Send ID named "tool-send" keeps its old manifest
    // at undo/tool-send/manifest.json, never under the SHA256 namespace.
    const normal = createFileChangeRecorder("agent_receiver", "tool-send", workspace)
    normal.observe({ source: "sessions_v2", type: "tool_batch_snapshot", data: {
      tool_call: { id: callId, function: { name: "edit_file", arguments: JSON.stringify({
        edits: [{ path, old_content: "AFTER_REAL_EDIT", new_content: "BEFORE_REAL_EDIT" }],
      }) } },
    } })
    normal.observe({ source: "sessions_v2", type: "tool_batch_result", data: {
      call_id: callId, result: { content: JSON.stringify({
        results: [{ path, ok: true, error: null, note: "none", replace_attempted: true }],
      }) },
    } })
    await normal.finish(directory)
    const normalManifest = JSON.parse(await readFile(join(directory, "undo", "tool-send", "manifest.json"), "utf8"))
    expect(normalManifest.sendId).toBe("tool-send")
    expect(JSON.parse(await readFile(manifestPath, "utf8")).sendId).toBe(sendId)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("Undo rejects malformed tool-send IDs and traversal rather than allowing arbitrary colons", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-unsafe-send-undo-"))
  const workspace = join(directory, "repo")
  const { mkdir } = await import("node:fs/promises")
  await mkdir(workspace)
  try {
    for (const invalid of ["tool-send:abc", "tool-send:" + "A".repeat(64),
      "tool-send:" + "a".repeat(63), "tool-send:" + "a".repeat(64) + "/../bad",
      "../escape", "a:b", "a\\b"]) {
      const recorder = createFileChangeRecorder("agent_receiver", invalid, workspace)
      const path = join(workspace, "test.cpp")
      recorder.observe({ source: "sessions_v2", type: "tool_batch_snapshot", data: {
        tool_call: { id: "call", function: { name: "edit_file", arguments: JSON.stringify({
          edits: [{ path, old_content: "original", new_content: "changed" }],
        }) } },
      } })
      recorder.observe({ source: "sessions_v2", type: "tool_batch_result", data: {
        call_id: "call", result: { content: JSON.stringify({
          results: [{ path, ok: true, error: null, note: "none", replace_attempted: true }],
        }) },
      } })
      await expect(recorder.finish(directory)).rejects.toMatchObject({
        source: "chat_workspace", operation: "file_undo", type: "validation_error",
        message: "Invalid Send ID",
      })
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
test("Undo uses real batch edit_file and only confirms after actual per-file results", async () => {
  const f = await fixture("first.txt", "after unique marker")
  try {
    const statuses: string[] = []
    const results: unknown[] = []
    const settled = await undoFileChanges({ directory: f.directory,
      conversationId: "conversation_test", sendId: "send_test",
      repository: f.workspace, executable: native,
      onStart: async row => { statuses.push(row.undo.status) },
      onResult: async (_, result) => { results.push(result) },
      onComplete: async row => { statuses.push(row.undo.status) },
    })
    expect(statuses).toEqual(["running", "settled"])
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ ok: true, error: null, note: "none" })
    expect(settled.undo.remaining).toBe(0)
    expect(await readFile(f.file, "utf8")).toBe(f.before)
    const confirmed = await confirmFileUndo(f.directory, "conversation_test", "send_test", f.workspace)
    expect(confirmed.undo.status).toBe("completed")
  } finally { await rm(f.directory, { recursive: true, force: true }) }
})

test("An actual native mismatch reports a failed file without a fake success", async () => {
  const f = await fixture("conflict.txt", "content changed by someone else")
  try {
    const results: unknown[] = []
    const settled = await undoFileChanges({ directory: f.directory,
      conversationId: "conversation_test", sendId: "send_test",
      repository: f.workspace, executable: native,
      onStart: async () => {}, onResult: async (_, result) => { results.push(result) },
      onComplete: async () => {},
    })
    expect(settled.undo.remaining).toBe(1)
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ ok: false, note: "old_data_not_found" })
    expect(await readFile(f.file, "utf8")).toBe("content changed by someone else")
  } finally { await rm(f.directory, { recursive: true, force: true }) }
})

test("ToolRuntime wrapper with one tool result and two native edit results records BOTH successful edits", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-file-changes-nested-"))
  const workspace = join(directory, "repo")
  const { mkdir } = await import("node:fs/promises")
  await mkdir(workspace)
  const first = "first.cpp", second = "second.cpp"
  const recorder = createFileChangeRecorder("nested_conv", "nested_send", workspace)
  const id = "hh_call_test/child/0"
  const edits = [
    { path: first, old_content: "before first", new_content: "after first" },
    { path: second, old_content: "before second", new_content: "after second" },
  ]
  try {
    recorder.observe({ source: "sessions_v2", type: "tool_batch_snapshot", data: {
      tool_call: { id, function: { name: "edit_file", arguments: JSON.stringify({ edits }) } },
    } })
    const payload = { call_id: id, version: 1,
      tool: { type: "function", function: { name: "edit_file" } },
      results: [{ ok: true, error: null, value: { call_id: id, tool: "edit_file", version: 1, ok: true,
        results: edits.map(edit => ({
          path: edit.path, ok: true, error: null, note: "none", replace_attempted: true,
        })),
      } }] }
    recorder.observe({ source: "sessions_v2", type: "tool_batch_result", data: {
      call_id: id, result: { content: JSON.stringify(payload) },
    } })
    const row = await recorder.finish(directory)
    expect(row?.files).toMatchObject([
      { path: first, edits: 1, additions: 1, deletions: 1 },
      { path: second, edits: 1, additions: 1, deletions: 1 },
    ])
    expect(row?.undo.remaining).toBe(2)
    const manifest = JSON.parse(await readFile(join(directory, "undo", "nested_send", "manifest.json"), "utf8"))
    expect(manifest.edits.map((edit: { path: string }) => edit.path)).toEqual([
      join(workspace, first), join(workspace, second),
    ])
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("Session totals count every old_content and new_content line per successful edit, without diffing", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-session-line-counts-"))
  const repository = join(directory, "repo")
  const { mkdir } = await import("node:fs/promises")
  await mkdir(repository)
  const recorder = createFileChangeRecorder("line_conv", "line_send", repository)
  const callId = "line-counts-child"
  const edits = [
    { path: "a.cpp", old_content: "same\nold\n", new_content: "same\nold\nnew\n" },
    { path: "a.cpp", old_content: "unchanged", new_content: "unchanged" },
    { path: "b.cpp", old_content: "", new_content: "one\r\ntwo\r\n" },
    { path: "b.cpp", old_content: "failed\nitem", new_content: "never\ncount\nthis" },
  ]
  try {
    recorder.observe({ source: "sessions_v2", type: "tool_batch_snapshot", data: {
      tool_call: { id: callId, function: { name: "edit_file", arguments: JSON.stringify({ edits }) } },
    } })
    const error = { source: "edit_file", operation: "replace", type: "validation_error",
      message: "old_content mismatch", data: [], causes: [] }
    recorder.observe({ source: "sessions_v2", type: "tool_batch_result", data: {
      call_id: callId, result: { content: JSON.stringify({ ok: false,
        results: edits.map((edit, index) => ({
          path: edit.path, ok: index !== 3, error: index === 3 ? error : null,
          note: index === 3 ? "old_data_not_found" : "none", replace_attempted: true,
        })) }),
      },
    } })
    const result = await recorder.finish(directory)
    expect(result?.files).toEqual([
      { path: "a.cpp", edits: 2, additions: 4, deletions: 3 },
      { path: "b.cpp", edits: 1, additions: 2, deletions: 0 },
    ])
    expect(result).toMatchObject({ additions: 6, deletions: 3 })
    expect(result?.undo.remaining).toBe(3)
    const manifest = JSON.parse(await readFile(join(directory, "undo", "line_send", "manifest.json"), "utf8"))
    expect(manifest.files).toEqual(result?.files)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("Partial ToolRuntime edit_file failure still records successful native indexes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-file-changes-partial-"))
  const workspace = join(directory, "repo")
  const { mkdir } = await import("node:fs/promises")
  await mkdir(workspace)
  const id = "hh_call_partial/child/0"
  const edits = [
    { path: "src/gateway.mts", old_content: "before a", new_content: "after a" },
    { path: "src/gateway.mts", old_content: "before b", new_content: "after b" },
    { path: "tests/gateway.test.mjs", old_content: "before test", new_content: "after test" },
    { path: "tests/gateway.test.mjs", old_content: "missing", new_content: "not applied" },
    { path: "README.md", old_content: "missing", new_content: "not applied" },
    { path: "README.md", old_content: "before docs", new_content: "after docs" },
  ]
  try {
    const recorder = createFileChangeRecorder("partial_conv", "partial_send", workspace)
    recorder.observe({ source: "sessions_v2", type: "tool_batch_snapshot", data: {
      tool_call: { id, function: { name: "edit_file", arguments: JSON.stringify({ edits }) } },
    } })
    const error = { source: "tool_runtime", operation: "invoke", type: "dependency_error",
      message: "Multiple tool operations failed", causes: [], data: [{
        call_id: id, tool: "edit_file", version: 1, failed_result_indexes: [3, 4],
        successful_results: [0, 1, 2, 5].map(index => ({
          index, result: { path: edits[index]!.path, ok: true, error: null,
            note: "none", replace_attempted: true },
        })),
      }] }
    const payload = { call_id: id, version: 1,
      tool: { type: "function", function: { name: "edit_file" } },
      results: [{ ok: false, value: null, error }] }
    recorder.observe({ source: "sessions_v2", type: "tool_batch_result", data: {
      call_id: id, result: { content: JSON.stringify(payload) },
    } })
    const row = await recorder.finish(directory)
    expect(row?.files).toEqual([
      { path: "src/gateway.mts", edits: 2, additions: 2, deletions: 2 },
      { path: "tests/gateway.test.mjs", edits: 1, additions: 1, deletions: 1 },
      { path: "README.md", edits: 1, additions: 1, deletions: 1 },
    ])
    expect(row?.undo.remaining).toBe(4)
    const manifest = JSON.parse(await readFile(join(directory, "undo", "partial_send", "manifest.json"), "utf8"))
    expect(manifest.edits).toHaveLength(4)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("Recorded all-rejected edit_file batch does not manufacture a file_changes schema failure", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-file-changes-rejected-"))
  const repository = join(directory, "repo")
  const { mkdir } = await import("node:fs/promises")
  await mkdir(repository)
  const id = "hh_call_b0bd5b6bb2f34dfc9e3332d37498de1e/child/0"
  const edits = [
    { path: "host/desktop/src/desktop_shell.css", old_content: "missing-a", new_content: "new-a" },
    { path: "host/desktop/src/desktop_shell.css", old_content: "missing-b", new_content: "new-b" },
  ]
  const recorder = createFileChangeRecorder("rejected_conv", "rejected_send", repository)
  try {
    recorder.observe({ source: "sessions_v2", type: "tool_batch_snapshot", data: {
      tool_call: { id, function: { name: "edit_file", arguments: JSON.stringify({ edits }) } },
    } })
    // This is the actual legacy ToolRuntime error structure observed in the DB:
    // both native edits were rejected, hence no successful_results were emitted.
    const error = { source: "tool_runtime", operation: "invoke", type: "dependency_error",
      message: "Multiple tool operations failed", data: [{ call_id: id, tool: "edit_file", version: 1 }],
      causes: edits.map(edit => ({ source: "edit_file", operation: "edit", type: "edit_rejected",
        message: "old_data_not_found", data: [{ path: edit.path, note: "old_data_not_found",
          replace_attempted: false }], causes: [] })),
    }
    const packet = { call_id: id, tool: { function: { name: "edit_file" } },
      results: [{ ok: false, value: null, error }] }
    expect(() => recorder.observe({ source: "sessions_v2", type: "tool_batch_result", data: {
      call_id: id, result: { content: JSON.stringify(packet) },
    } })).not.toThrow()
    expect(await recorder.finish(directory)).toBeNull()
    // An uncorrelated failure must still be rejected rather than hidden.
    const invalid = createFileChangeRecorder("rejected_conv", "invalid_send", repository)
    invalid.observe({ source: "sessions_v2", type: "tool_batch_snapshot", data: {
      tool_call: { id, function: { name: "edit_file", arguments: JSON.stringify({ edits }) } },
    } })
    const wrong = { ...error, causes: [{ ...error.causes[0]!, data: [{ path: "other.css",
      note: "old_data_not_found", replace_attempted: false }] }, error.causes[1]!] }
    expect(() => invalid.observe({ source: "sessions_v2", type: "tool_batch_result", data: {
      call_id: id, result: { content: JSON.stringify({ ...packet, results: [{ ok: false,
        value: null, error: wrong }] }) },
    } })).toThrow()
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("Partial success metadata with missing indexes is rejected, never guessed", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-file-changes-partial-invalid-"))
  const workspace = join(directory, "repo")
  const { mkdir } = await import("node:fs/promises")
  await mkdir(workspace)
  const id = "hh_call_corrupt/child/0"
  const recorder = createFileChangeRecorder("invalid_conv", "invalid_send", workspace)
  try {
    recorder.observe({ source: "sessions_v2", type: "tool_batch_snapshot", data: {
      tool_call: { id, function: { name: "edit_file", arguments: JSON.stringify({ edits: [
        { path: "a.cpp", old_content: "a", new_content: "b" },
        { path: "b.cpp", old_content: "a", new_content: "b" },
      ] }) } },
    } })
    const error = { source: "tool_runtime", operation: "invoke", type: "dependency_error",
      message: "Partial result incomplete", causes: [], data: [{
        call_id: id, tool: "edit_file", version: 1, failed_result_indexes: [],
        successful_results: [{ index: 0, result: {
          path: "a.cpp", ok: true, error: null, note: "none", replace_attempted: true,
        } }],
      }] }
    expect(() => recorder.observe({ source: "sessions_v2", type: "tool_batch_result", data: {
      call_id: id, result: { content: JSON.stringify({ call_id: id, version: 1,
        tool: { function: { name: "edit_file" } },
        results: [{ ok: false, value: null, error }],
      }) },
    } })).toThrow()
    expect(await recorder.finish(directory)).toBeNull()
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("write batch counts every successful child, even alongside failures and repeated paths", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-file-changes-write-batch-"))
  const repository = join(directory, "repo")
  const { mkdir } = await import("node:fs/promises")
  await mkdir(repository)
  const id = "write_batch/child/0"
  const writes = [
    { filePath: "a.txt", content: "one\ntwo\n" },
    { filePath: "directory", content: "not written" },
    { filePath: "a.txt", content: "three" },
    { filePath: "nested/new.txt", content: "" },
    { filePath: "another.txt", content: "alpha\r\nbeta\r\n" },
  ]
  const recorder = createFileChangeRecorder("write_conv", "write_send", repository)
  try {
    const snapshot = { source: "sessions_v2", type: "tool_batch_snapshot", data: {
      tool_call: { id, function: { name: "write", arguments: JSON.stringify({ writes }) } },
    } }
    recorder.observe(snapshot)
    recorder.observe(snapshot)
    const outcomes = writes.map((write, index) => index === 1
      ? { filePath: write.filePath, ok: false, error: { message: "Path is a directory" } }
      : { filePath: write.filePath, ok: true, output: "Wrote file successfully.",
        metadata: { filepath: resolve(repository, write.filePath), exists: index === 2 } })
    // This shape is the actual ToolRuntime wrapper around the native write
    // result: the outer child succeeds, but the inner aggregate is false.
    const result = { source: "sessions_v2", type: "tool_batch_result", data: {
      call_id: id, result: { content: JSON.stringify({ call_id: id, version: 1,
        tool: { function: { name: "write" } },
        results: [{ ok: true, error: null, value: { ok: false, results: outcomes } }],
      }) },
    } }
    recorder.observe(result)
    recorder.observe(result)
    const row = await recorder.finish(directory)
    expect(row?.files).toEqual([
      { path: "a.txt", edits: 2, additions: 3, deletions: 0 },
      { path: "nested/new.txt", edits: 1, additions: 0, deletions: 0 },
      { path: "another.txt", edits: 1, additions: 2, deletions: 0 },
    ])
    expect(row).toMatchObject({ additions: 5, deletions: 0, undo: { remaining: 0 } })
    const manifest = JSON.parse(await readFile(join(directory, "undo", "write_send", "manifest.json"), "utf8"))
    expect(manifest.edits).toEqual([]) // write has no safe edit_file inverse
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("write and edit_file in one Send combine their counts; only edit_file enters Undo", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-file-changes-write-mixed-"))
  const repository = join(directory, "repo")
  const { mkdir } = await import("node:fs/promises")
  await mkdir(repository)
  const recorder = createFileChangeRecorder("mixed_conv", "mixed_send", repository)
  try {
    recorder.observe({ source: "sessions_v2", type: "tool_call", data: {
      tool_call: { id: "edit1", function: { name: "edit_file", arguments: JSON.stringify({
        edits: [{ path: "shared.txt", old_content: "before\nline", new_content: "after" }],
      }) } },
    } })
    recorder.observe({ source: "sessions_v2", type: "tool_result", data: {
      call_id: "edit1", result: { content: JSON.stringify({ results: [
        { path: "shared.txt", ok: true, error: null, note: "none", replace_attempted: true },
      ] }) },
    } })
    recorder.observe({ source: "sessions_v2", type: "tool_batch_snapshot", data: {
      tool_call: { id: "write1", function: { name: "write", arguments: {
        writes: [{ filePath: "shared.txt", content: "replacement\nsecond line" },
          { filePath: "fresh.txt", content: "new file" }],
      } } },
    } })
    recorder.observe({ source: "sessions_v2", type: "tool_batch_result", data: {
      call_id: "write1", result: { content: JSON.stringify({ ok: true, results: [
        { filePath: "shared.txt", ok: true, output: "Wrote file successfully.",
          metadata: { filepath: resolve(repository, "shared.txt"), exists: true } },
        { filePath: "fresh.txt", ok: true, output: "Wrote file successfully.",
          metadata: { filepath: resolve(repository, "fresh.txt"), exists: false } },
      ] }) },
    } })
    const row = await recorder.finish(directory)
    expect(row?.files).toEqual([
      { path: "shared.txt", edits: 2, additions: 3, deletions: 2 },
      { path: "fresh.txt", edits: 1, additions: 1, deletions: 0 },
    ])
    expect(row?.undo.remaining).toBe(1)
    const manifest = JSON.parse(await readFile(join(directory, "undo", "mixed_send", "manifest.json"), "utf8"))
    expect(manifest.edits.map((edit: {path:string}) => edit.path)).toEqual([resolve(repository, "shared.txt")])
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("write failures without trustworthy per-file outcomes are never counted", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-file-changes-write-invalid-"))
  const repository = join(directory, "repo")
  const { mkdir } = await import("node:fs/promises")
  await mkdir(repository)
  const recorder = createFileChangeRecorder("bad_write_conv", "bad_write_send", repository)
  const id = "write-invalid/child/0"
  try {
    recorder.observe({ source: "sessions_v2", type: "tool_batch_snapshot", data: {
      tool_call: { id, function: { name: "write", arguments: JSON.stringify({
        writes: [{ filePath: "one.txt", content: "first" }, { filePath: "two.txt", content: "second" }],
      }) } },
    } })
    const failure = { source: "tool_runtime", operation: "invoke", type: "dependency_error",
      message: "Unable to execute native write", data: [], causes: [] }
    recorder.observe({ source: "sessions_v2", type: "tool_batch_result", data: {
      call_id: id, result: { content: JSON.stringify({ call_id: id,
        tool: { function: { name: "write" } },
        results: [{ ok: false, value: null, error: failure }],
      }) },
    } })
    expect(await recorder.finish(directory)).toBeNull()

    const invalid = createFileChangeRecorder("bad_write_conv", "bad_write_send2", repository)
    invalid.observe({ source: "sessions_v2", type: "tool_snapshot", data: {
      tool_call: { id, function: { name: "write", arguments: JSON.stringify({
        writes: [{ filePath: "one.txt", content: "first" }, { filePath: "two.txt", content: "second" }],
      }) } },
    } })
    expect(() => invalid.observe({ source: "sessions_v2", type: "tool_result", data: {
      call_id: id, result: { content: JSON.stringify({ ok: true, results: [
        { filePath: "one.txt", ok: true, output: "Wrote file successfully.",
          metadata: { filepath: resolve(repository, "one.txt"), exists: false } },
        { filePath: "wrong.txt", ok: true, output: "Wrote file successfully.",
          metadata: { filepath: resolve(repository, "wrong.txt"), exists: false } },
      ] }) },
    } })).toThrow()
    expect(await invalid.finish(directory)).toBeNull()
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("A ToolRuntime failure without per-edit results is not treated as an edit success", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-file-changes-nested-fail-"))
  const workspace = join(directory, "repo")
  const { mkdir } = await import("node:fs/promises")
  await mkdir(workspace)
  try {
    const recorder = createFileChangeRecorder("failed_conv", "failed_send", workspace)
    const id = "hh_call_failure/child/0"
    recorder.observe({ source: "sessions_v2", type: "tool_batch_snapshot", data: {
      tool_call: { id, function: { name: "edit_file", arguments: JSON.stringify({ edits: [
        { path: "one.cpp", old_content: "before", new_content: "after" },
        { path: "two.cpp", old_content: "before", new_content: "after" },
      ] }) } },
    } })
    recorder.observe({ source: "sessions_v2", type: "tool_batch_result", data: {
      call_id: id, result: { content: JSON.stringify({ version: 1, call_id: id,
        tool: { function: { name: "edit_file" } },
        results: [{ ok: false, value: null, error: {
          source: "tool_runtime", operation: "invoke", type: "dependency_error",
          message: "Tool result entry failed", data: [], causes: [],
        } }],
      }) },
    } })
    expect(await recorder.finish(directory)).toBeNull()
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("Several edits of the same file are reversed in one native batch in reverse order", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-file-undo-chain-"))
  const workspace = join(directory, "repo")
  const file = join(workspace, "chain.txt")
  const { mkdir } = await import("node:fs/promises")
  await mkdir(workspace)
  await writeFile(file, "third state")
  try {
    const recorder = createFileChangeRecorder("chain_conv", "chain_send", workspace)
    for (const [index, old_content, new_content] of [
      [1, "first state", "second state"],
      [2, "second state", "third state"],
    ] as const) {
      const id = `call_${index}`
      recorder.observe({ source: "sessions_v2", type: "tool_batch_snapshot", data: {
        tool_call: { id, function: { name: "edit_file",
          arguments: JSON.stringify({ edits: [{ path: file, old_content, new_content }] }) } },
      } })
      recorder.observe({ source: "sessions_v2", type: "tool_batch_result", data: { call_id: id,
        result: { content: JSON.stringify({
          results: [{ path: file, ok: true, error: null, note: "none", replace_attempted: true }],
        }) } } })
    }
    const initial = await recorder.finish(directory)
    expect(initial?.files[0]?.edits).toBe(2)
    const results: boolean[] = []
    const state = await undoFileChanges({ directory, conversationId: "chain_conv",
      sendId: "chain_send", repository: workspace, executable: native,
      onStart: async () => {}, onResult: async (_, result) => { results.push(result.ok) },
      onComplete: async () => {} })
    expect(results).toEqual([true, true])
    expect(state.undo.remaining).toBe(0)
    expect(await readFile(file, "utf8")).toBe("first state")
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("An executable failure with no per-file result does not invent an edited file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-file-undo-failed-"))
  const workspace = join(directory, "repo")
  const { mkdir } = await import("node:fs/promises")
  await mkdir(workspace)
  try {
    const recorder = createFileChangeRecorder("failed_conv", "failed_send", workspace)
    recorder.observe({ source: "sessions_v2", type: "tool_call", data: {
      tool_call: { id: "failed_edit", function: { name: "edit_file", arguments: JSON.stringify({
        edits: [{ path: "missing.txt", old_content: "old", new_content: "new" }],
      }) } },
    } })
    recorder.observe({ source: "sessions_v2", type: "tool_result", data: {
      call_id: "failed_edit", result: { content: JSON.stringify({ ok: false, results: [],
        error: { code: "executable_start_failed", message: "actual native failure" } }) },
    } })
    expect(await recorder.finish(directory)).toBeNull()
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("Repeated Undo saves one durable history directory per actual attempt and allows retry after confirmation", async () => {
  const f = await fixture("retry.cpp", "external conflicting content")
  try {
    const perform = async () => undoFileChanges({
      directory: f.directory, conversationId: "conversation_test", sendId: "send_test",
      repository: f.workspace, executable: native,
      onStart: async () => {}, onResult: async () => {}, onComplete: async () => {},
    })
    const first = await perform()
    expect(first.undo.attempts).toHaveLength(1)
    expect(first.undo.attempts[0]?.results.map(result => result.ok)).toEqual([false])
    await confirmFileUndo(f.directory, "conversation_test", "send_test", f.workspace)
    await writeFile(f.file, "after unique marker")
    const second = await perform()
    expect(second.undo.attempts).toHaveLength(2)
    expect(second.undo.attempts[1]?.results.map(result => result.ok)).toEqual([true])
    expect(second.undo.remaining).toBe(0)
    expect(await readFile(f.file, "utf8")).toBe(f.before)
    const confirmed = await confirmFileUndo(f.directory, "conversation_test", "send_test", f.workspace)
    expect(confirmed.undo.attempts.map(attempt => attempt.status)).toEqual(["completed", "completed"])
    for (const attempt of confirmed.undo.attempts) {
      const state = JSON.parse(await readFile(join(f.directory, "undo", "send_test",
        "history", attempt.id, "state.json"), "utf8"))
      expect(state.id).toBe(attempt.id)
      expect(state.results).toHaveLength(1)
      expect(state.status).toBe("completed")
    }
  } finally { await rm(f.directory, { recursive: true, force: true }) }
})

test("Retry replays only the failed file of the exact Send, keeping successful file untouched and creating a new tab", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-file-undo-partial-"))
  const workspace = join(directory, "repo")
  const { mkdir } = await import("node:fs/promises")
  await mkdir(workspace)
  const good = join(workspace, "good.cpp"), bad = join(workspace, "bad.cpp")
  await writeFile(good, "good after")
  await writeFile(bad, "external conflict")
  try {
    const recorder = createFileChangeRecorder("partial_conv", "partial_send", workspace)
    recorder.observe({ source: "sessions_v2", type: "tool_batch_snapshot", data: {
      tool_call: { id: "real_edit", function: { name: "edit_file", arguments: JSON.stringify({
        edits: [
          { path: good, old_content: "good before", new_content: "good after" },
          { path: bad, old_content: "bad before", new_content: "bad after" },
        ],
      }) } },
    } })
    recorder.observe({ source: "sessions_v2", type: "tool_batch_result", data: {
      call_id: "real_edit", result: { content: JSON.stringify({ results: [
        { path: good, ok: true, error: null, note: "none", replace_attempted: true },
        { path: bad, ok: true, error: null, note: "none", replace_attempted: true },
      ] }) },
    } })
    expect((await recorder.finish(directory))?.undo.remaining).toBe(2)
    const run = async () => undoFileChanges({ directory, conversationId: "partial_conv", sendId: "partial_send",
      repository: workspace, executable: native, onStart: async () => {},
      onResult: async () => {}, onComplete: async () => {} })
    const first = await run()
    expect(first.undo.attempts[0]?.results.map(item => [item.path, item.ok])).toEqual([
      ["bad.cpp", false], ["good.cpp", true],
    ])
    expect(first.undo.remaining).toBe(1)
    expect(await readFile(good, "utf8")).toBe("good before")
    await confirmFileUndo(directory, "partial_conv", "partial_send", workspace)

    await writeFile(bad, "bad after")
    const second = await run()
    expect(second.undo.attempts).toHaveLength(2)
    expect(second.undo.attempts[1]?.results).toMatchObject([{ path: "bad.cpp", ok: true }])
    expect(second.undo.attempts[1]?.results[0]?.editIndex).toBe(1)
    expect(second.undo.remaining).toBe(0)
    expect(await readFile(good, "utf8")).toBe("good before")
    expect(await readFile(bad, "utf8")).toBe("bad before")
    await confirmFileUndo(directory, "partial_conv", "partial_send", workspace)
    await expect(run()).rejects.toMatchObject({ source: "chat_workspace", type: "state_error" })
    const { readdir } = await import("node:fs/promises")
    expect(await readdir(join(directory, "undo", "partial_send", "history"))).toHaveLength(2)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("Multiple edits in one file retry only the failed edit index", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-file-undo-one-file-"))
  const workspace = join(directory, "repo")
  const { mkdir } = await import("node:fs/promises")
  await mkdir(workspace)
  const path = join(workspace, "source.cpp")
  await writeFile(path, "ALPHA_CONFLICT and BETA_AFTER")
  try {
    const recorder = createFileChangeRecorder("same_conv", "same_send", workspace)
    recorder.observe({ source: "sessions_v2", type: "tool_batch_snapshot", data: {
      tool_call: { id: "same_file_edit", function: { name: "edit_file", arguments: JSON.stringify({
        edits: [
          { path, old_content: "ALPHA_BEFORE", new_content: "ALPHA_AFTER" },
          { path, old_content: "BETA_BEFORE", new_content: "BETA_AFTER" },
        ],
      }) } },
    } })
    recorder.observe({ source: "sessions_v2", type: "tool_batch_result", data: {
      call_id: "same_file_edit", result: { content: JSON.stringify({ results: [
        { path, ok: true, error: null, note: "none", replace_attempted: true },
        { path, ok: true, error: null, note: "none", replace_attempted: true },
      ] }) },
    } })
    expect((await recorder.finish(directory))?.files).toHaveLength(1)
    const run = async () => undoFileChanges({ directory, conversationId: "same_conv", sendId: "same_send",
      repository: workspace, executable: native, onStart: async () => {},
      onResult: async () => {}, onComplete: async () => {} })
    const first = await run()
    expect(first.undo.attempts[0]?.results.map(item => [item.editIndex, item.ok])).toEqual([
      [1, true], [0, false],
    ])
    expect(first.undo.remaining).toBe(1)
    await confirmFileUndo(directory, "same_conv", "same_send", workspace)
    await writeFile(path, "ALPHA_AFTER and BETA_BEFORE")
    const second = await run()
    expect(second.undo.attempts[1]?.results).toMatchObject([{ editIndex: 0, ok: true }])
    expect(await readFile(path, "utf8")).toBe("ALPHA_BEFORE and BETA_BEFORE")
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("An inconsistent persisted failed-attempt record is rejected without creating another Undo attempt", async () => {
  const f = await fixture("mismatch.cpp", "external conflicting content")
  try {
    const run = async () => undoFileChanges({ directory: f.directory,
      conversationId: "conversation_test", sendId: "send_test",
      repository: f.workspace, executable: native,
      onStart: async () => {}, onResult: async () => {}, onComplete: async () => {} })
    const first = await run()
    const latest = first.undo.attempts[0]!
    await confirmFileUndo(f.directory, "conversation_test", "send_test", f.workspace)
    const historyPath = join(f.directory, "undo", "send_test", "history", latest.id, "state.json")
    const history = JSON.parse(await readFile(historyPath, "utf8"))
    history.results[0].path = "another-file.cpp"
    await writeFile(historyPath, JSON.stringify(history))
    await writeFile(f.file, "after unique marker")
    await expect(run()).rejects.toMatchObject({
      source: "chat_workspace", operation: "file_undo", type: "schema_error",
    })
    expect(await readFile(f.file, "utf8")).toBe("after unique marker")
    const manifest = JSON.parse(await readFile(join(f.directory, "undo", "send_test", "manifest.json"), "utf8"))
    expect(manifest.undo.attempts).toHaveLength(1)
  } finally { await rm(f.directory, { recursive: true, force: true }) }
})
