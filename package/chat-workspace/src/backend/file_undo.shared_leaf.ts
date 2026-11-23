/** @shared-leaf-reason: File Undo is one deterministic persistence and
 * native rollback owner composed by the public Workspace Host and the
 * separately source-pinned File Undo Public API. Both use exactly the same
 * ledger callbacks and canonical error identity, with no implementation copy.
 * @shared-leaf-alternatives: Public-to-Public import joined two independent
 * lifecycles; copying File Undo would diverge on native result/rollback proof. */
import { spawn } from "node:child_process"
import { open, mkdir, readFile, realpath, rename } from "node:fs/promises"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { randomUUID } from "node:crypto"
import type { FileChangesRow, FileUndoAttempt, FileUndoResult } from "@hh/desktop-protocol/types"

type HHError = { source: string; operation: string; type: string; message: string;
  data: unknown[]; causes: HHError[] }
type UndoEdit = { path: string; oldContent: string; newContent: string; done: boolean }
type InverseEdit = { editIndex: number; path: string; oldContent: string; newContent: string }
type FileOperation =
  | { kind: "edit"; path: string; oldContent: string; newContent: string }
  | { kind: "write"; path: string; content: string }
type LedgerPort = {
  register(batch: { id: string; order: number; operations: readonly FileOperation[] }): void
  settle(id: string, outcomes: readonly boolean[]): boolean
  snapshot(): { files: { path: string; edits: number; additions: number; deletions: number }[];
    edits: UndoEdit[] }
}
/** The native, immutable ledger SDK owns the exact original operations. */
export type FileUndoPorts = {
  createFileChangeLedger(): LedgerPort
  planInverseEdits(edits: readonly UndoEdit[], selectedIndexes?: readonly number[]): InverseEdit[]
  applyUndoResult(edits: readonly UndoEdit[], planned: InverseEdit, outcome: {
    path: string; ok: boolean; error: HHError | null
  }): UndoEdit[]
  is_hh_error(value: unknown): value is HHError
  normalize_error(value: unknown, context: {
    source: string; operation: string; data?: unknown[]
  }): HHError
}

export function createFileUndoOwner(ports: FileUndoPorts) {
  const { createFileChangeLedger, planInverseEdits, applyUndoResult, is_hh_error, normalize_error } = ports
type Edit = { path: string; old_content: string; new_content: string; done: boolean }
type Write = { path: string; content: string }
type RecordedCall = { type: "edit"; entries: Edit[] } | { type: "write"; entries: Write[] }
type ExecuteTarget = { id: string; tool: string; callId: string; call: RecordedCall }
type Manifest = { version: 1; conversationId: string; sendId: string; repository: string;
  files: FileChangesRow["files"]; edits: Edit[];
  undo: FileChangesRow["undo"] }
type NativeResult = { path: string; ok: boolean; error: HHError | null;
  note: string; replace_attempted: boolean }
type NativePacket = { ok: boolean; call_id: string; results: NativeResult[] }

// Undo validates untrusted native tool and persisted JSON records in its own owner.
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const fail = (operation: string, type: string, message: string, data: unknown[] = [], causes: HHError[] = []): HHError =>
  ({ source: "chat_workspace", operation, type, message, data, causes })
const inWorkspace = (root: string, path: string) => {
  const full = resolve(root, path)
  const suffix = relative(root, full)
  if (suffix === ".." || suffix.startsWith(`..${sep}`) || isAbsolute(suffix))
    throw fail("file_undo", "permission_error", "Undo target is outside the repository", [{ path }])
  return full
}
/** An agent-to-agent Send has a stable tool-send:SHA256 identity, but ':' is
 * not a valid directory component on Windows. Keep the ORIGINAL Send ID in
 * events/manifest; only its private storage path uses a safe namespace. */
const safeSendId = (id: string): string[] => {
  const toolSend = /^tool-send:([a-f0-9]{64})$/.exec(id)
  if (toolSend) return ["tool-send", toolSend[1]!]
  if (/^[a-zA-Z0-9_-]{1,160}$/.test(id)) return [id]
  throw fail("file_undo", "validation_error", "Invalid Send ID", [{ sendId: id }])
}
const storagePath = (directory: string, sendId: string) =>
  join(directory, "undo", ...safeSendId(sendId), "manifest.json")
const attemptPath = (directory: string, sendId: string, attemptId: string) => {
  safeSendId(attemptId)
  return join(directory, "undo", ...safeSendId(sendId), "history", attemptId, "state.json")
}
async function save(path: string, manifest: Manifest | FileUndoAttempt) {
  await mkdir(resolve(path, ".."), { recursive: true })
  const temp = `${path}.${randomUUID()}.tmp`
  const file = await open(temp, "wx")
  try {
    await file.writeFile(JSON.stringify(manifest), "utf8")
    await file.sync()
  } finally { await file.close() }
  await rename(temp, path)
}
async function load(directory: string, sendId: string, conversationId: string, repository: string): Promise<Manifest> {
  const path = storagePath(directory, sendId)
  let raw: unknown
  try { raw = JSON.parse(await readFile(path, "utf8")) }
  catch (cause) { throw fail("file_undo", "storage_error", "Cannot read Undo manifest",
    [{ path }], [normalize_error(cause, { source: "chat_workspace", operation: "read_undo" })]) }
  if (!object(raw) || raw.version !== 1 || raw.conversationId !== conversationId
    || raw.sendId !== sendId || raw.repository !== repository || !Array.isArray(raw.edits)
    || !Array.isArray(raw.files) || !object(raw.undo)
    || !Array.isArray(raw.undo.history) || !["idle", "running", "settled", "completed"].includes(String(raw.undo.status))
    || raw.undo.attempts !== undefined && (!Array.isArray(raw.undo.attempts)
      || raw.undo.attempts.some(attempt => !object(attempt) || typeof attempt.id !== "string"
        || !Number.isSafeInteger(attempt.startedAt) || !Array.isArray(attempt.results)
        || !["running", "settled", "completed"].includes(String(attempt.status))))
    || raw.edits.some(edit => !object(edit) || typeof edit.path !== "string"
      || typeof edit.old_content !== "string" || typeof edit.new_content !== "string"
      || typeof edit.done !== "boolean"))
    throw fail("file_undo", "schema_error", "Invalid Undo manifest", [{ path }])
  // Pre-history manifests retain their real flat results. Do not invent
  // attempt boundaries for records that never carried one.
  return { ...raw, undo: { ...raw.undo, attempts: raw.undo.attempts ?? [] } } as Manifest
}
/** Retry selection is read from the previous, durably confirmed Undo attempt,
 * then resolved against the same Send's manifest. It never replays a successful
 * edit from that attempt. Native edit_file retains content-match ownership.
 */
async function failedEdits(directory: string, sendId: string, manifest: Manifest) {
  const edits = manifest.edits.map((edit, index) => ({ edit, index }))
  const last = manifest.undo.attempts.at(-1)
  if (!last) return edits.filter(({ edit }) => !edit.done)
  if (last.status !== "completed")
    throw fail("file_undo", "state_error", "Previous Undo attempt has not completed", [{ sendId, attemptId: last.id }])
  const historyPath = attemptPath(directory, sendId, last.id)
  let saved: unknown
  try { saved = JSON.parse(await readFile(historyPath, "utf8")) }
  catch (cause) {
    throw fail("file_undo", "storage_error", "Cannot read previous Undo attempt",
      [{ sendId, attemptId: last.id, path: historyPath }],
      [normalize_error(cause, { source: "chat_workspace", operation: "read_undo_history" })])
  }
  if (!object(saved) || saved.id !== last.id || saved.status !== "completed"
    || !Array.isArray(saved.results) || JSON.stringify(saved.results) !== JSON.stringify(last.results))
    throw fail("file_undo", "schema_error", "Undo history does not match Send manifest",
      [{ sendId, attemptId: last.id, path: historyPath }])
  const failed = last.results.filter(result => !result.ok)
  if (!failed.length) return []
  const indexed = failed.every(result => Number.isSafeInteger(result.editIndex))
    && last.results.every(result => Number.isSafeInteger(result.editIndex))
  if (!indexed) {
    // Older records identify only paths. Preserve compatibility, but only
    // retry unfinished edits for paths with a recorded native failure.
    const failedPaths = new Set(failed.map(result => result.path))
    return edits.filter(({ edit }) => !edit.done
      && failedPaths.has(relative(manifest.repository, edit.path).replaceAll("\\", "/")))
  }
  const failedIndices = new Set<number>()
  const observedIndices = new Set<number>()
  for (const result of last.results) {
    const index = result.editIndex!
    const edit = manifest.edits[index]
    if (!edit || result.path !== relative(manifest.repository, edit.path).replaceAll("\\", "/")
      || edit.done === !result.ok || observedIndices.has(index))
      throw fail("file_undo", "schema_error", "Invalid Undo edit identity or status",
        [{ sendId, attemptId: last.id, editIndex: index, path: result.path }])
    observedIndices.add(index)
    if (!result.ok) failedIndices.add(index)
  }
  const pending = edits.filter(({ edit }) => !edit.done)
  if (pending.some(({ index }) => !failedIndices.has(index)) || pending.length !== failedIndices.size)
    throw fail("file_undo", "schema_error", "Pending edits and failed Undo results disagree",
      [{ sendId, attemptId: last.id, pending: pending.map(item => item.index),
        failed: [...failedIndices] }])
  return pending
}
const ledgerEdit = (edit: Edit): UndoEdit => ({ path: edit.path,
  oldContent: edit.old_content, newContent: edit.new_content, done: edit.done })
const manifestEdit = (edit: UndoEdit): Edit => ({ path: edit.path,
  old_content: edit.oldContent, new_content: edit.newContent, done: edit.done })
function row(manifest: Manifest): FileChangesRow {
  return { id: `file-changes:${manifest.conversationId}:${manifest.sendId}`, type: "file_changes",
    conversationId: manifest.conversationId, sendId: manifest.sendId, files: manifest.files,
    additions: manifest.files.reduce((n, file) => n + file.additions, 0),
    deletions: manifest.files.reduce((n, file) => n + file.deletions, 0),
    undo: { ...manifest.undo, remaining: manifest.edits.filter(edit => !edit.done).length } }
}
function argumentsObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw === "string") {
    try { raw = JSON.parse(raw) } catch { return null }
  }
  return object(raw) ? raw : null
}
function toolChanges(call: unknown): RecordedCall | null {
  if (!object(call) || !object(call.function)
    || (call.function.name !== "edit_file" && call.function.name !== "write")) return null
  const args = argumentsObject(call.function.arguments)
  if (call.function.name === "edit_file") {
    if (!args || !Array.isArray(args.edits)) return null
    return { type: "edit", entries: args.edits.map((edit: unknown) => {
      if (!object(edit) || typeof edit.path !== "string" || !edit.path
        || typeof edit.old_content !== "string" || typeof edit.new_content !== "string")
        throw fail("file_changes", "schema_error", "Invalid native edit_file arguments")
      return { path: edit.path, old_content: edit.old_content, new_content: edit.new_content, done: false }
    }) }
  }
  if (!args || !Array.isArray(args.writes)) return null
  return { type: "write", entries: args.writes.map((item: unknown) => {
    if (!object(item) || typeof item.filePath !== "string" || !item.filePath
      || typeof item.content !== "string")
      throw fail("file_changes", "schema_error", "Invalid native write arguments")
    return { path: item.filePath, content: item.content }
  }) }
}
/** A failing edit_file batch may still have succeeded at specific indexes.
 * Only the native, call-ID-bound success list is authoritative; the failure
 * envelope alone never proves that an edit was applied.
 */
function partialNativeResults(error: HHError, callId: string, edits: Edit[], repository: string): { results: (unknown | null)[] } | null {
  const expected = edits.length
  const records = error.data.filter(detail => object(detail) && detail.call_id === callId
    && detail.tool === "edit_file" && detail.version === 1)
  if (!records.length) return null
  if (records.length !== 1) throw fail("file_changes", "schema_error", "Ambiguous partial edit results", [{ callId }])
  const record = records[0]!
  // ToolRuntime before the all-failed-batch fix omitted both index arrays if
  // every edit failed. Accept only a complete, ordered set of explicit native
  // edit rejections whose paths match the requested edits. Never guess success.
  if (object(record) && record.failed_result_indexes === undefined
    && record.successful_results === undefined && error.causes.length === expected
    && error.causes.every((cause, index) => cause.source === "edit_file"
      && cause.operation === "edit" && cause.type === "edit_rejected"
      && cause.data.some(detail => object(detail) && typeof detail.path === "string"
        && resolve(repository, detail.path) === resolve(repository, edits[index]!.path)
        && detail.replace_attempted === false)))
    return { results: Array(expected).fill(null) }
  if (!object(record) || !Array.isArray(record.failed_result_indexes)
    || !Array.isArray(record.successful_results))
    throw fail("file_changes", "schema_error", "Incomplete partial edit results", [{ callId }])
  const results: (unknown | null)[] = Array(expected).fill(null)
  const indexes = new Set<number>()
  for (const index of record.failed_result_indexes) {
    if (typeof index !== "number" || !Number.isSafeInteger(index)
      || index < 0 || index >= expected || indexes.has(index))
      throw fail("file_changes", "schema_error", "Invalid failed edit index", [{ callId, index }])
    indexes.add(index)
  }
  for (const entry of record.successful_results) {
    const index = object(entry) ? entry.index : undefined
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0
      || index >= expected || indexes.has(index) || !object(entry?.result)
      || entry.result.ok !== true || entry.result.error !== null
      || typeof entry.result.path !== "string")
      throw fail("file_changes", "schema_error", "Invalid successful partial edit", [{ callId }])
    indexes.add(index)
    results[index] = entry.result
  }
  if (indexes.size !== expected)
    throw fail("file_changes", "schema_error", "Partial edit result indexes are incomplete", [{ callId, expected, received: indexes.size }])
  return { results }
}
function nativeContent(value: unknown, callId: string, edits: Edit[], repository: string): { results: (unknown | null)[] } | null {
  if (!object(value) || !("content" in value)) throw fail("file_changes", "schema_error", "Missing native tool result content")
  const raw = value.content
  if (typeof raw !== "string") throw fail("file_changes", "schema_error", "Native edit result content is not text")
  let parsed: unknown
  try { parsed = JSON.parse(raw) }
  catch (cause) { throw fail("file_changes", "schema_error", "Native edit result is not JSON", [],
    [normalize_error(cause, { source: "chat_workspace", operation: "parse_edit_result" })]) }
  // A rejected or cancelled edit may legitimately have no per-file results.
  // Preserve its original error in the native timeline; only actual successes
  // enter the undo manifest. Do not substitute a missing-result error here.
  if (object(parsed) && parsed.status === "error" && is_hh_error(parsed.error))
    return partialNativeResults(parsed.error, callId, edits, repository)
  if (object(parsed) && parsed.ok === false && Array.isArray(parsed.results)
    && parsed.results.length === 0 && object(parsed.error))
    return is_hh_error(parsed.error) ? partialNativeResults(parsed.error, callId, edits, repository) : null
  // ToolRuntime owns a single result for each tool invocation, whereas
  // edit_file owns one result for EACH edit. Unwrap exactly one successful
  // ToolRuntime result before reading the native per-edit results.
  if (object(parsed) && object(parsed.tool) && Array.isArray(parsed.results)) {
    if (!object(parsed.tool.function) || parsed.tool.function.name !== "edit_file"
      || parsed.call_id !== callId || parsed.results.length !== 1)
      throw fail("file_changes", "schema_error", "Invalid ToolRuntime edit_file result envelope", [{ callId }])
    const entry: unknown = parsed.results[0]
    if (!object(entry) || typeof entry.ok !== "boolean" || !("error" in entry) || !("value" in entry))
      throw fail("file_changes", "schema_error", "Invalid ToolRuntime edit_file result", [{ callId }])
    if (!entry.ok) {
      if (entry.value !== null || !is_hh_error(entry.error))
        throw fail("file_changes", "schema_error", "Inconsistent ToolRuntime edit_file failure", [{ callId }])
      return partialNativeResults(entry.error, callId, edits, repository)
    }
    if (entry.error !== null || !object(entry.value))
      throw fail("file_changes", "schema_error", "Invalid successful ToolRuntime edit_file result", [{ callId }])
    parsed = entry.value
  }
  if (!object(parsed) || !Array.isArray(parsed.results))
    throw fail("file_changes", "schema_error", "Native edit result has no results array")
  if (parsed.call_id !== undefined && parsed.call_id !== callId
    || parsed.tool !== undefined && parsed.tool !== "edit_file")
    throw fail("file_changes", "schema_error", "Native edit result identity differs from request", [{ callId }])
  return { ...parsed, results: parsed.results }
}

/** Write is a nontransactional batch: the tool result contains one real outcome
 * per writes[] entry even when the aggregate write reports ok=false.
 */
function nativeWriteContent(value: unknown, callId: string): { results: unknown[]; ok: boolean } | null {
  if (!object(value) || typeof value.content !== "string")
    throw fail("file_changes", "schema_error", "Missing native write result content", [{ callId }])
  let parsed: unknown
  try { parsed = JSON.parse(value.content) }
  catch (cause) { throw fail("file_changes", "schema_error", "Native write result is not JSON", [{ callId }],
    [normalize_error(cause, { source: "chat_workspace", operation: "parse_write_result" })]) }
  if (object(parsed) && parsed.status === "error" && is_hh_error(parsed.error)) return null
  if (object(parsed) && parsed.ok === false && Array.isArray(parsed.results)
    && parsed.results.length === 0 && object(parsed.error)) return null
  if (object(parsed) && object(parsed.tool) && Array.isArray(parsed.results)) {
    if (!object(parsed.tool.function) || parsed.tool.function.name !== "write"
      || parsed.call_id !== callId || parsed.results.length !== 1)
      throw fail("file_changes", "schema_error", "Invalid ToolRuntime write result envelope", [{ callId }])
    const entry = parsed.results[0]
    if (!object(entry) || typeof entry.ok !== "boolean" || !("error" in entry) || !("value" in entry))
      throw fail("file_changes", "schema_error", "Invalid ToolRuntime write result", [{ callId }])
    if (!entry.ok) {
      if (entry.value !== null || !is_hh_error(entry.error))
        throw fail("file_changes", "schema_error", "Inconsistent ToolRuntime write failure", [{ callId }])
      return null
    }
    if (entry.error !== null || !object(entry.value))
      throw fail("file_changes", "schema_error", "Invalid successful ToolRuntime write result", [{ callId }])
    parsed = entry.value
  }
  if (!object(parsed) || typeof parsed.ok !== "boolean" || !Array.isArray(parsed.results))
    throw fail("file_changes", "schema_error", "Native write result has no per-file outcomes", [{ callId }])
  if (parsed.call_id !== undefined && parsed.call_id !== callId
    || parsed.tool !== undefined && parsed.tool !== "write")
    throw fail("file_changes", "schema_error", "Native write result identity differs from request", [{ callId }])
  return { ok: parsed.ok, results: parsed.results }
}

function createFileChangeRecorder(conversationId: string, sendId: string, repository: string) {
  const calls = new Map<string, RecordedCall>()
  const ledger = createFileChangeLedger()
  const order = new Map<string, number>()
  const seen = new Set<string>()
  // Execute's provider result and native child events describe the SAME calls.
  // Keep native identities so either event path can supply an outcome once.
  const executes = new Map<string, ExecuteTarget[]>()
  const recordResult = (id: string, value: unknown) => {
    if (seen.has(id)) return
    const batch = calls.get(id)
    if (!batch) return
    const result = batch.type === "edit"
      ? nativeContent(value, id, batch.entries, repository)
      : nativeWriteContent(value, id)
    if (result === null) { seen.add(id); calls.delete(id); return }
    if (result.results.length !== batch.entries.length)
      throw fail("file_changes", "schema_error", "Native file operation result count differs from request",
        [{ callId: id, expected: batch.entries.length, received: result.results.length }])
    if (batch.type === "write" && "ok" in result
      && result.ok !== result.results.every(item => object(item) && item.ok === true))
      throw fail("file_changes", "schema_error", "Native write aggregate success disagrees with its entries", [{ callId: id }])
    const outcomes: boolean[] = []
    for (let index = 0; index < batch.entries.length; index++) {
      const actual = result.results[index]
      // Null indexes were explicitly reported as failed in a validated
      // partial batch; never invent a success or undo operation for them.
      if (actual === null) { outcomes.push(false); continue }
      if (batch.type === "write") {
        const entry = batch.entries[index]!
        if (!object(actual) || typeof actual.ok !== "boolean"
          || typeof actual.filePath !== "string"
          || resolve(repository, actual.filePath) !== resolve(repository, entry.path)
          || (actual.ok && (!object(actual.metadata)
            || typeof actual.metadata.filepath !== "string"
            || resolve(repository, actual.metadata.filepath) !== resolve(repository, entry.path)
            || actual.output !== "Wrote file successfully."))
          || (!actual.ok && (!object(actual.error) || typeof actual.error.message !== "string")))
          throw fail("file_changes", "schema_error", "Invalid native write entry result", [{ callId: id, index }])
        outcomes.push(actual.ok)
        continue
      }
      if (!object(actual) || typeof actual.ok !== "boolean" || !("error" in actual))
        throw fail("file_changes", "schema_error", "Native edit result is incomplete", [{ callId: id, index }])
      if (actual.ok ? actual.error !== null : !is_hh_error(actual.error))
        throw fail("file_changes", "schema_error", "Native edit result has an inconsistent error",
          [{ callId: id, index, result: actual }])
      if (typeof actual.path !== "string"
        || resolve(repository, actual.path) !== resolve(repository, batch.entries[index]!.path))
        throw fail("file_changes", "schema_error", "Native edit result path differs from request",
          [{ callId: id, index, expected: batch.entries[index]!.path, received: actual.path }])
      outcomes.push(actual.ok)
    }
    // Native wire validation stays here. The SDK owns confirmed changes/order.
    ledger.register({ id, order: order.get(id)!, operations: batch.entries.map(entry => batch.type === "write"
      ? { kind: "write" as const, path: resolve(repository, entry.path), content: (entry as Write).content }
      : { kind: "edit" as const, path: resolve(repository, entry.path),
        oldContent: (entry as Edit).old_content, newContent: (entry as Edit).new_content }) })
    ledger.settle(id, outcomes)
    seen.add(id)
    calls.delete(id)
  }
  return {
    observe(event: { source: string; type: string; data: unknown }) {
      if (event.source !== "sessions_v2" || !object(event.data)) return
      const data = event.data
      if (event.type === "tool_snapshot" || event.type === "tool_batch_snapshot"
        || event.type === "tool_call") {
        const call = data.tool_call
        if (!object(call) || typeof call.id !== "string" || seen.has(call.id)) return
        const parsed = toolChanges(call)
        if (parsed) {
          calls.set(call.id, parsed)
          if (!order.has(call.id)) order.set(call.id, order.size)
        }
        if (object(call.function) && call.function.name === "Execute") {
          const args = argumentsObject(call.function.arguments)
          if (!args || !Array.isArray(args.calls)) return
          const targets: ExecuteTarget[] = []
          const ids = new Set<string>()
          for (const [index, child] of args.calls.entries()) {
            // Invalid Execute requests never run. Only Session's native routing
            // contract (parent/child/index) identifies actual file operations.
            if (!object(child) || typeof child.id !== "string" || !child.id
              || ids.has(child.id) || typeof child.tool !== "string" || !object(child.data)) return
            ids.add(child.id)
            const parsedChild = toolChanges({ function: { name: child.tool, arguments: child.data } })
            if (parsedChild) targets.push({ id: child.id, tool: child.tool,
              callId: `${call.id}/child/${index}`, call: parsedChild })
          }
          if (targets.length) {
            executes.set(call.id, targets)
            for (const target of targets) {
              if (!seen.has(target.callId)) calls.set(target.callId, target.call)
              if (!order.has(target.callId)) order.set(target.callId, order.size)
            }
          }
        }
      }
      if (event.type !== "tool_result" && event.type !== "tool_batch_result") return
      const id = data.call_id
      if (typeof id !== "string" || seen.has(id)) return
      const targets = executes.get(id)
      if (!targets) { recordResult(id, data.result); return }
      // A mixed batch may carry images as separate content parts. File outcomes
      // still live in its single structured input_text envelope, not modelText.
      let content = object(data.result) ? data.result.content : undefined
      if (Array.isArray(content)) {
        const text = content.filter(part => object(part) && part.type === "input_text")
        content = text.length === 1 && object(text[0]) ? text[0].text : undefined
      }
      const result = argumentsObject(content)
      if (result?.status === "error" && is_hh_error(result.error)) {
        seen.add(id); executes.delete(id); return
      }
      if (!result || !Array.isArray(result.results))
        throw fail("file_changes", "schema_error", "Execute result has no child outcomes", [{ callId: id }])
      const children = new Map<string, Record<string, unknown>>()
      for (const child of result.results) {
        if (!object(child) || typeof child.id !== "string" || children.has(child.id))
          throw fail("file_changes", "schema_error", "Invalid Execute child identity", [{ callId: id }])
        children.set(child.id, child)
      }
      for (const target of targets) {
        const child = children.get(target.id)
        if (!child || child.tool !== target.tool || !("value" in child) || !("error" in child)
          || child.error !== null && !is_hh_error(child.error)
          || child.value === null && child.error === null)
          throw fail("file_changes", "schema_error", "Execute child outcome differs from request",
            [{ callId: id, childId: target.id, tool: target.tool }])
        recordResult(target.callId, { content: JSON.stringify(child.value === null
          ? { status: "error", error: child.error } : child.value) })
      }
      seen.add(id)
      executes.delete(id)
    },
    async finish(directory: string): Promise<FileChangesRow | null> {
      const snapshot = ledger.snapshot()
      if (!snapshot.files.length) return null
      const edits = snapshot.edits.map(manifestEdit)
      const manifest: Manifest = { version: 1, conversationId, sendId, repository,
        files: snapshot.files.map(file => ({ ...file,
          path: relative(repository, file.path).replaceAll("\\", "/") })), edits,
        undo: { status: "idle", history: [], attempts: [], remaining: edits.length } }
      await save(storagePath(directory, sendId), manifest)
      return row(manifest)
    },
  }
}
function executeNative(executable: string, workspace: string, sendId: string, edits: readonly InverseEdit[]): Promise<NativePacket> {
  return new Promise((resolvePacket, rejectPacket) => {
    const child = spawn(executable, ["--", "edit_file", "--toolcall-stdin"], {
      cwd: workspace, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
    })
    const stdout: Buffer[] = [], stderr: Buffer[] = []
    let size = 0
    child.stdout.on("data", (part: Buffer) => { size += part.length; if (size <= 10 * 1024 * 1024) stdout.push(part) })
    child.stderr.on("data", (part: Buffer) => { if (Buffer.concat(stderr).length < 65536) stderr.push(part) })
    child.on("error", cause => rejectPacket(fail("file_undo", "process_error", "Unable to start native edit_file",
      [{ executable }], [normalize_error(cause, { source: "chat_workspace", operation: "spawn_edit_file" })])))
    child.on("close", code => {
      if (size > 10 * 1024 * 1024) return rejectPacket(fail("file_undo", "protocol_error", "Native edit_file output exceeds limit"))
      const raw = Buffer.concat(stdout).toString("utf8")
      let packet: unknown
      try { packet = JSON.parse(raw) } catch (cause) {
        return rejectPacket(fail("file_undo", "protocol_error", "Native edit_file did not return valid JSON",
          [{ code, stderr: Buffer.concat(stderr).toString("utf8") }],
          [normalize_error(cause, { source: "chat_workspace", operation: "parse_native_edit" })]))
      }
      if (code !== 0 || !object(packet) || packet.call_id !== sendId
        || typeof packet.ok !== "boolean" || !Array.isArray(packet.results)
        || packet.results.length !== edits.length
        || packet.results.some((entry: unknown) => !object(entry)
          || typeof entry.path !== "string" || typeof entry.ok !== "boolean"
          || !("error" in entry) || (entry.ok ? entry.error !== null : !is_hh_error(entry.error))
          || typeof entry.note !== "string" || typeof entry.replace_attempted !== "boolean"
          ))
        return rejectPacket(fail("file_undo", "protocol_error", "Native edit_file returned an incomplete or invalid batch",
          [{ code, expected: edits.length, packet }]))
      resolvePacket(packet as NativePacket)
    })
    child.stdin.on("error", cause => rejectPacket(normalize_error(cause,
      { source: "chat_workspace", operation: "write_native_edit_stdin" })))
    child.stdin.end(JSON.stringify({ version: 1, tool: "edit_file", call_id: sendId,
      arguments: { requests: edits.map(edit => ({ path: edit.path,
        old_content: edit.oldContent, new_content: edit.newContent })) } }))
  })
}
async function undoFileChanges(input: { directory: string; conversationId: string; sendId: string;
  repository: string; executable: string; onStart(row: FileChangesRow): Promise<void>;
  onResult(row: FileChangesRow, result: FileUndoResult): Promise<void>;
  onComplete(row: FileChangesRow): Promise<void> }) {
  const { directory, conversationId, sendId, repository, executable } = input
  const path = storagePath(directory, sendId)
  const manifest = await load(directory, sendId, conversationId, repository)
  if (manifest.undo.status === "running" || manifest.undo.status === "settled")
    throw fail("file_undo", "state_error", "Undo has not reached its confirmed completion", [{ conversationId, sendId }])
  const pending = await failedEdits(directory, sendId, manifest)
  if (!pending.length) {
    throw fail("file_undo", "state_error", "No failed edits remain for this Send",
      [{ conversationId, sendId }])
  }
  const plan = planInverseEdits(manifest.edits.map(ledgerEdit), pending.map(item => item.index))
  const realRoot = await realpath(repository)
  for (const { edit } of pending) {
    // Authorization is path-only; content matching remains exclusively in the
    // existing edit_file tool. Symlinks cannot escape the trusted repository.
    const candidatePath = inWorkspace(repository, edit.path)
    let actual: string
    try { actual = await realpath(candidatePath) }
    catch (cause) {
      throw fail("file_undo", "filesystem_error", "Cannot resolve Undo target",
        [{ path: candidatePath }], [normalize_error(cause, { source: "chat_workspace", operation: "realpath" })])
    }
    inWorkspace(realRoot, actual)
  }
  const attempt: FileUndoAttempt = { id: randomUUID(), startedAt: Date.now(), status: "running", results: [] }
  manifest.undo.attempts.push(attempt)
  manifest.undo.status = "running"
  await save(path, manifest)
  await save(attemptPath(directory, sendId, attempt.id), attempt)
  await input.onStart(row(manifest))
  // One invocation, native array execution; no extra read/verification step.
  const packet = await executeNative(executable, repository, sendId, plan)
  for (let index = 0; index < pending.length; index++) {
    const response = packet.results[index]!
    const source = plan[index]!
    manifest.edits = applyUndoResult(manifest.edits.map(ledgerEdit), plan[index]!, {
      path: resolve(repository, response.path), ok: response.ok, error: response.error,
    }).map(manifestEdit)
    const result: FileUndoResult = { path: relative(repository, source.path).replaceAll("\\", "/"),
      editIndex: source.editIndex,
      ok: response.ok, error: response.error, note: response.note,
      replace_attempted: response.replace_attempted, at: Date.now() }
    manifest.undo.history.push(result)
    attempt.results.push(result)
    await save(path, manifest)
    await save(attemptPath(directory, sendId, attempt.id), attempt)
    await input.onResult(row(manifest), result)
  }
  manifest.undo.status = "settled"
  attempt.status = "settled"
  attempt.finishedAt = Date.now()
  await save(path, manifest)
  await save(attemptPath(directory, sendId, attempt.id), attempt)
  await input.onComplete(row(manifest))
  return row(manifest)
}
/** Final durable confirmation is separate from native result availability. */
async function confirmFileUndo(directory: string, conversationId: string,
  sendId: string, repository: string): Promise<FileChangesRow> {
  const path = storagePath(directory, sendId)
  const manifest = await load(directory, sendId, conversationId, repository)
  if (manifest.undo.status !== "settled" && manifest.undo.status !== "completed")
    throw fail("file_undo", "state_error", "Undo has no complete native batch to confirm",
      [{ conversationId, sendId, status: manifest.undo.status }])
  manifest.undo.status = "completed"
  const attempt = manifest.undo.attempts.at(-1)
  if (attempt?.status === "settled") {
    attempt.status = "completed"
    await save(attemptPath(directory, sendId, attempt.id), attempt)
  }
  await save(path, manifest)
  return row(manifest)
}
/** Move a pre-split Root archive into Chat-owned Undo storage. Root supplies
 * data, never an executable path or a local filesystem authority. Old absolute
 * edit paths are rebased ONLY after proving they were inside the old repo.
 * The existing native edit_file still content-matches every inverse edit. */
async function importLegacyUndoArchive(directory: string, conversationId: string,
  sendId: string, repository: string, archive: unknown): Promise<FileChangesRow> {
  if (!object(archive) || !object(archive.manifest) || !Array.isArray(archive.history))
    throw fail("file_undo_import", "schema_error", "Invalid Root Undo archive")
  const raw = archive.manifest
  if (raw.version !== 1 || raw.conversationId !== conversationId || raw.sendId !== sendId
    || typeof raw.repository !== "string" || !isAbsolute(raw.repository)
    || !Array.isArray(raw.edits) || !Array.isArray(raw.files)
    || !object(raw.undo) || (raw.undo.attempts !== undefined && !Array.isArray(raw.undo.attempts))
    || !Array.isArray(raw.undo.history)
    || archive.history.length !== (raw.undo.attempts ?? []).length)
    throw fail("file_undo_import", "schema_error", "Root Undo archive identity or structure differs")
  const oldRoot = resolve(raw.repository)
  const inside = (root: string, candidate: string): string => {
    if (typeof candidate !== "string" || !isAbsolute(candidate))
      throw fail("file_undo_import", "schema_error", "Undo archive has a nonabsolute edit path")
    const suffix = relative(root, resolve(candidate))
    if (suffix === ".." || suffix.startsWith(".." + sep) || isAbsolute(suffix))
      throw fail("file_undo_import", "permission_error", "Undo archive edit escapes its original repository")
    return suffix
  }
  const edits = raw.edits.map((edit: unknown) => {
    if (!object(edit) || typeof edit.path !== "string" ||
      typeof edit.old_content !== "string" || typeof edit.new_content !== "string" ||
      typeof edit.done !== "boolean")
      throw fail("file_undo_import", "schema_error", "Invalid archived edit")
    return { ...edit, path: resolve(repository, inside(oldRoot, edit.path)) }
  })
  if (raw.files.some((file: unknown) => !object(file) || typeof file.path !== "string"
    || isAbsolute(file.path) || file.path.split(/[\\/]/).includes("..")))
    throw fail("file_undo_import", "schema_error", "Unsafe archived file row")
  const pending = (raw.undo.attempts ?? []) as Array<{ id: string }>
  for (let index = 0; index < pending.length; index++) {
    const entry = archive.history[index]
    if (!object(entry) || entry.id !== pending[index]?.id ||
      !/^[a-zA-Z0-9_-]{1,160}$/.test(entry.id as string) ||
      !Array.isArray(entry.results))
      throw fail("file_undo_import", "schema_error", "Incomplete archived Undo attempt history")
  }
  const converted = { ...raw, repository, edits,
    undo: { ...raw.undo, attempts: pending } } as Manifest
  // Validate the full imported schema using the original loader before any
  // Undo is allowed. The archive is scoped to this exact conversation/Send.
  // Publish the manifest LAST. An interrupted import must not expose a
  // seemingly complete Send whose referenced attempt history is still absent.
  for (const entry of archive.history as FileUndoAttempt[])
    await save(attemptPath(directory, sendId, entry.id), entry)
  const target = storagePath(directory, sendId)
  await save(target, converted)
  return row(await load(directory, sendId, conversationId, repository))
}
  return { createFileChangeRecorder, undoFileChanges, confirmFileUndo, importLegacyUndoArchive }
}
