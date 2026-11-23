import { test, expect } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createFileUndoOwner } from "../src/backend/file_undo.shared_leaf.ts"
import { createFileChangeLedger, planInverseEdits, applyUndoResult } from "@hh/file-change-ledger"
import { is_hh_error, normalize_error } from "@hh/error-contract"

const { createFileChangeRecorder } = createFileUndoOwner({
  createFileChangeLedger, planInverseEdits, applyUndoResult, is_hh_error, normalize_error,
})

type Child = { id: string; tool: string; data: Record<string, unknown> }
const failure = { source: "edit_file", operation: "replace", type: "validation_error",
  message: "old_content mismatch", data: [], causes: [] }
const edit = (path: string) => ({ path, old_content: "old\nline", new_content: "new" })
const write = (filePath: string) => ({ filePath, content: "first\nsecond\n" })
const mixed: Child[] = [
  { id: "read", tool: "read", data: { reads: [{ filePath: "ignored.txt" }] } },
  { id: "write", tool: "write", data: { writes: [write("created-a.txt"), write("created-b.txt")] } },
  { id: "edit-a", tool: "edit_file", data: { edits: [edit("edited-a.txt")] } },
  { id: "shell", tool: "TerminalRun", data: { commands: ["echo nothing"] } },
  { id: "edit-bc", tool: "edit_file", data: { edits: [edit("edited-b.txt"), edit("edited-c.txt")] } },
]
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "hh-file-execute-"))
  const repository = join(directory, "repo")
  const recorder = createFileChangeRecorder("conv", "send", repository)
  const observe = (type: string, data: unknown) => recorder.observe({ source: "sessions_v2", type, data })
  const snapshot = (children: Child[], type = "tool_snapshot", id = "parent") => observe(type, {
    tool_call: { id, function: { name: "Execute", arguments: JSON.stringify({ calls: children }) } },
  })
  const native = (child: Child, index: number, parent = "parent") => {
    const callId = `${parent}/child/${index}`
    const value = child.tool === "write" ? { ok: true,
      results: (child.data.writes as ReturnType<typeof write>[]).map(entry => ({
        filePath: entry.filePath, ok: true, output: "Wrote file successfully.",
        metadata: { filepath: resolve(repository, entry.filePath), exists: false },
      })) } : child.tool === "edit_file" ? { ok: true, tool: "edit_file", call_id: callId,
      results: (child.data.edits as ReturnType<typeof edit>[]).map(entry => ({
        path: entry.path, ok: true, error: null, note: "none", replace_attempted: true,
      })) } : { modelText: "not a file operation" }
    return { call_id: callId, tool: { function: { name: child.tool } },
      results: [{ ok: true, error: null, value }] }
  }
  const records = (children: Child[], parent = "parent") => children.map((child, index) => ({
    id: child.id, tool: child.tool, error: null, value: native(child, index, parent),
  }))
  const parentResult = (results: unknown[], id = "parent", images = false) => {
    const text = JSON.stringify({ results, modelText: "do not parse this summary" })
    observe("tool_result", { call_id: id, result: { content: images
      ? [{ type: "input_text", text }, { type: "input_image", image_url: "data:image/png;base64,AA==" }]
      : text } })
  }
  const childEvents = (children: Child[], parent = "parent") => children.forEach((child, index) => {
    const id = `${parent}/child/${index}`
    observe("tool_batch_snapshot", { tool_call: { id,
      function: { name: child.tool, arguments: JSON.stringify(child.data) } } })
    observe("tool_batch_result", { call_id: id, result: { content: JSON.stringify(native(child, index, parent)) } })
  })
  return { directory, repository, recorder, observe, snapshot, native, records, parentResult, childEvents,
    cleanup: () => rm(directory, { recursive: true, force: true }) }
}

for (const type of ["tool_snapshot", "tool_call", "tool_batch_snapshot"]) {
  test(`Execute ${type}: 2 writes + 3 edited distinct files in a mixed batch counts 5, not 4`, async () => {
    const f = await fixture()
    try {
      f.snapshot(mixed, type)
      // Results are correlated by explicit child id/tool, never by mixed-array index.
      f.parentResult(f.records(mixed).reverse())
      const row = await f.recorder.finish(f.directory)
      expect(row?.files.map(file => file.path)).toEqual([
        "created-a.txt", "created-b.txt", "edited-a.txt", "edited-b.txt", "edited-c.txt",
      ])
      expect(row).toMatchObject({ additions: 7, deletions: 6, undo: { remaining: 3 } })
      const manifest = JSON.parse(await readFile(join(f.directory, "undo/send/manifest.json"), "utf8"))
      expect(manifest.edits.map((entry: { path: string }) => entry.path)).toEqual([
        "edited-a.txt", "edited-b.txt", "edited-c.txt",
      ].map(path => resolve(f.repository, path)))
    } finally { await f.cleanup() }
  })
}

for (const order of ["children-first", "parent-first", "interleaved"]) {
  test(`Execute and child events (${order}) count each successful operation exactly once`, async () => {
    const f = await fixture()
    try {
      f.snapshot(mixed)
      if (order === "children-first") f.childEvents(mixed)
      if (order === "interleaved") f.childEvents(mixed.slice(0, 3))
      f.snapshot(mixed, "tool_call") // Session emits this again after child execution.
      f.parentResult(f.records(mixed))
      f.childEvents(mixed)
      f.parentResult(f.records(mixed))
      f.snapshot(mixed)
      const row = await f.recorder.finish(f.directory)
      expect(row?.files).toHaveLength(5)
      expect(row?.files.every(file => file.edits === 1)).toBe(true)
      expect(row).toMatchObject({ additions: 7, deletions: 6, undo: { remaining: 3 } })
    } finally { await f.cleanup() }
  })
}

test("Execute snapshot alone can bind native child results without separate child snapshots", async () => {
  const f = await fixture()
  try {
    f.snapshot(mixed)
    mixed.forEach((child, index) => f.observe("tool_batch_result", {
      call_id: `parent/child/${index}`, result: { content: JSON.stringify(f.native(child, index)) },
    }))
    expect((await f.recorder.finish(f.directory))?.files).toHaveLength(5)
  } finally { await f.cleanup() }
})

test("Execute counts repeated paths once but retains every write/edit and isolates parent identities", async () => {
  const f = await fixture()
  const children: Child[] = [
    { id: "same-id", tool: "write", data: { writes: [write("shared.txt")] } },
    { id: "edit", tool: "edit_file", data: { edits: [edit("shared.txt"), edit("shared.txt")] } },
  ]
  try {
    for (const parent of ["first", "second"]) {
      f.snapshot(children, "tool_snapshot", parent)
      f.parentResult(f.records(children, parent), parent)
      f.childEvents(children, parent)
    }
    const row = await f.recorder.finish(f.directory)
    expect(row?.files).toEqual([{ path: "shared.txt", edits: 6, additions: 8, deletions: 8 }])
    expect(row?.undo.remaining).toBe(4)
  } finally { await f.cleanup() }
})

test("Execute fills missing earlier results without changing Undo execution order", async () => {
  const f = await fixture()
  const children: Child[] = [
    { id: "first", tool: "edit_file", data: { edits: [edit("shared.txt")] } },
    { id: "second", tool: "edit_file", data: {
      edits: [{ path: "shared.txt", old_content: "new", new_content: "final" }],
    } },
  ]
  try {
    f.snapshot(children)
    f.observe("tool_batch_result", { call_id: "parent/child/1",
      result: { content: JSON.stringify(f.native(children[1]!, 1)) } })
    f.parentResult(f.records(children))
    const row = await f.recorder.finish(f.directory)
    expect(row?.files).toEqual([{ path: "shared.txt", edits: 2, additions: 2, deletions: 3 }])
    const manifest = JSON.parse(await readFile(join(f.directory, "undo/send/manifest.json"), "utf8"))
    expect(manifest.edits.map((entry: { new_content: string }) => entry.new_content)).toEqual(["new", "final"])
  } finally { await f.cleanup() }
})

test("All 64 Execute children are visited, including multiple write and edit_file tools", async () => {
  const f = await fixture()
  const children: Child[] = Array.from({ length: 64 }, (_, index) => index % 3 === 0
    ? { id: `read-${index}`, tool: "read", data: { reads: [{ filePath: "ignored.txt" }] } }
    : index % 3 === 1
      ? { id: `write-${index}`, tool: "write", data: { writes: [write(`created-${index}-a`), write(`created-${index}-b`)] } }
      : { id: `edit-${index}`, tool: "edit_file", data: { edits: [edit(`edited-${index}-a`), edit(`edited-${index}-b`)] } })
  try {
    f.snapshot(children)
    f.parentResult(f.records(children))
    const row = await f.recorder.finish(f.directory)
    expect(row?.files).toHaveLength(84)
    expect(row).toMatchObject({ additions: 126, deletions: 84, undo: { remaining: 42 } })
  } finally { await f.cleanup() }
})

test("Execute mixed image content still counts all write/edit results", async () => {
  const f = await fixture()
  try {
    f.snapshot(mixed)
    f.parentResult(f.records(mixed), "parent", true)
    expect((await f.recorder.finish(f.directory))?.files).toHaveLength(5)
  } finally { await f.cleanup() }
})

test("Execute preserves partial write/edit successes and ignores rejected children", async () => {
  const f = await fixture()
  try {
    f.snapshot(mixed)
    const results: { id: string; tool: string; error: unknown; value: unknown }[] = f.records(mixed)
    const writeValue = f.native(mixed[1]!, 1).results[0]!.value as { ok: boolean; results: unknown[] }
    writeValue.ok = false
    writeValue.results[1] = { filePath: "created-b.txt", ok: false, error: { message: "denied" } }
    results[1]!.value = { call_id: "parent/child/1", tool: { function: { name: "write" } },
      results: [{ ok: true, error: null, value: writeValue }] }
    results[2]!.value = null
    results[2]!.error = failure
    const partial = { ...failure, data: [{ call_id: "parent/child/4", tool: "edit_file", version: 1,
      failed_result_indexes: [1], successful_results: [{ index: 0, result: {
        path: "edited-b.txt", ok: true, error: null, note: "none", replace_attempted: true,
      } }] }] }
    results[4]!.value = { call_id: "parent/child/4", tool: { function: { name: "edit_file" } },
      results: [{ ok: false, value: null, error: partial }] }
    results[4]!.error = partial
    f.parentResult(results)
    const row = await f.recorder.finish(f.directory)
    expect(row?.files.map(file => file.path)).toEqual(["created-a.txt", "edited-b.txt"])
    expect(row?.undo.remaining).toBe(1)
  } finally { await f.cleanup() }
})

test("real Execute regression: all-rejected CSS child cannot hide partial test-file successes", async () => {
  const f = await fixture()
  const parent = "hh_call_b0bd5b6bb2f34dfc9e3332d37498de1e"
  const css = "host/desktop/src/desktop_shell.css"
  const testFile = "host/desktop/test/panel-motion.browser.cjs"
  const children: Child[] = [
    { id: "css-fix", tool: "edit_file", data: { edits: [edit(css), edit(css)] } },
    { id: "test-fix", tool: "edit_file", data: { edits: [edit(testFile), edit(testFile), edit(testFile)] } },
  ]
  const nativeError = (path: string) => ({ source: "edit_file", operation: "edit",
    type: "edit_rejected", message: "old_data_not_found",
    data: [{ path, note: "old_data_not_found", replace_attempted: false }], causes: [] })
  try {
    f.snapshot(children, "tool_snapshot", parent)
    const cssId = `${parent}/child/0`
    const cssError = { source: "tool_runtime", operation: "invoke", type: "dependency_error",
      message: "Multiple tool operations failed", causes: [nativeError(css), nativeError(css)],
      data: [{ call_id: cssId, tool: "edit_file", version: 1 }] }
    const testId = `${parent}/child/1`
    const testError = { source: "tool_runtime", operation: "invoke", type: "dependency_error",
      message: "Tool result entry failed", causes: [nativeError(testFile)],
      data: [{ call_id: testId, tool: "edit_file", version: 1,
        failed_result_indexes: [0], successful_results: [1, 2].map(index => ({
          index, result: { path: testFile, ok: true, error: null,
            note: "none", replace_attempted: true },
        })) }] }
    const result = (call_id: string, error: unknown) => ({ call_id,
      tool: { function: { name: "edit_file" } }, results: [{ ok: false, value: null, error }] })
    for (const [id, error] of [[cssId, cssError], [testId, testError]] as const) {
      f.observe("tool_batch_result", { call_id: id,
        result: { content: JSON.stringify(result(id, error)) } })
    }
    // The parent reports the same child results once more; do not double-count.
    f.parentResult([{ id: "css-fix", tool: "edit_file", error: cssError,
      value: result(cssId, cssError) }, { id: "test-fix", tool: "edit_file",
      error: testError, value: result(testId, testError) }], parent)
    const row = await f.recorder.finish(f.directory)
    expect(row?.files).toEqual([{ path: testFile.replaceAll("\\", "/"), edits: 2,
      additions: 2, deletions: 4 }])
    expect(row?.undo.remaining).toBe(2)
  } finally { await f.cleanup() }
})

for (const corrupt of ["missing", "duplicate", "wrong-tool", "wrong-call-id"]) {
  test(`Execute rejects ${corrupt} child outcomes instead of guessing successful files`, async () => {
    const f = await fixture()
    try {
      const children = [mixed[1]!]
      f.snapshot(children)
      const results = f.records(children)
      if (corrupt === "missing") results.pop()
      if (corrupt === "duplicate") results.push(results[0]!)
      if (corrupt === "wrong-tool") results[0]!.tool = "read"
      if (corrupt === "wrong-call-id") results[0]!.value.call_id = "unrelated/child/0"
      expect(() => f.parentResult(results)).toThrow()
      expect(await f.recorder.finish(f.directory)).toBeNull()
    } finally { await f.cleanup() }
  })
}

test("Rejected Execute and snapshots without outcomes never create file changes", async () => {
  const f = await fixture()
  try {
    f.snapshot(mixed)
    expect(await f.recorder.finish(f.directory)).toBeNull()
    f.observe("tool_result", { call_id: "parent", result: {
      content: JSON.stringify({ status: "error", error: failure }),
    } })
    expect(await f.recorder.finish(f.directory)).toBeNull()
  } finally { await f.cleanup() }
})
