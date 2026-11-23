/** File Changes and Undo are Chat-local filesystem operations. Root supplies
 * only original Session events and an authenticated historical archive API. */
import { readFile, readdir, rename, writeFile, rm } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { is_hh_error, normalize_error } from "@hh/error-contract"
import { createFileChangeLedger, planInverseEdits, applyUndoResult } from "@hh/file-change-ledger"
import { createFileUndoOwner } from "./file_undo.shared_leaf.js"

type Link = { repositoryPath: string; modelDirectory: string }
type Identity = { conversationId: string; sendId: string }
type NativeEvent = { source: string; type: string; data: unknown }
type Update = Identity & { phase: "start" | "result" | "complete" | "confirmed"; row: unknown; result?: unknown }
const keyOf = (id: Identity) => JSON.stringify([id.conversationId, id.sendId])
const { createFileChangeRecorder, undoFileChanges, confirmFileUndo } =
  createFileUndoOwner({ createFileChangeLedger, planInverseEdits, applyUndoResult,
    is_hh_error, normalize_error })

export function createChatFileChangesOwner(options: {
  link(conversationId: string): Link | null
  executable: string
  update(input: Update): void
  report(cause: unknown, conversationId: string): void
}) {
  const recorders = new Map<string, { recorder: ReturnType<typeof createFileChangeRecorder>; failed: boolean }>()
  const undoing = new Set<string>()
  const linked = (id: Identity): Link => {
    const link = options.link(id.conversationId)
    if (!link) throw { source: "chat_workspace", operation: "file_changes", type: "state_error",
      message: "Conversation has no Chat-local repository link",
      data: [{ conversationId: id.conversationId }], causes: [] }
    return link
  }
  const partsFor = (id: Identity): string[] => {
    if (/^tool-send:[a-f0-9]{64}$/.test(id.sendId)) return ["tool-send", id.sendId.slice(10)]
    if (/^[a-zA-Z0-9_-]{1,160}$/.test(id.sendId)) return [id.sendId]
    throw { source: "chat_workspace", operation: "file_undo",
      type: "validation_error", message: "Invalid Undo Send identity", data: [id], causes: [] }
  }
  const saveRow = async (id: Identity, row: unknown) => {
    const path = join(linked(id).modelDirectory, "undo", ...partsFor(id), "row.json")
    const next = path + "." + randomUUID() + ".tmp"
    try {
      await writeFile(next, JSON.stringify(row), { encoding: "utf8", flag: "wx" })
      await rename(next, path)
    } finally { await rm(next, { force: true }) }
  }
  const readRows = async (directory: string): Promise<unknown[]> => {
    let children
    try { children = await readdir(directory, { withFileTypes: true }) }
    catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") return []
      throw cause
    }
    const rows = []
    for (const child of children) {
      if (!child.isDirectory() || !/^[a-zA-Z0-9_-]{1,160}$/.test(child.name)) continue
      const folder = join(directory, child.name)
      if (child.name === "tool-send") { rows.push(...await readRows(folder)); continue }
      try { rows.push(JSON.parse(await readFile(join(folder, "row.json"), "utf8"))) }
      catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause
      }
    }
    return rows
  }
  return {
    rows(conversationId: string) {
      return readRows(join(linked({ conversationId, sendId: "" }).modelDirectory, "undo"))
    },
    observe(id: Identity, event: NativeEvent) {
      if (event.source !== "sessions_v2" || !["tool_snapshot", "tool_batch_snapshot",
        "tool_call", "tool_result", "tool_batch_result"].includes(event.type)) return
      const key = keyOf(id)
      let record = recorders.get(key)
      if (!record) {
        const link = linked(id)
        record = { recorder: createFileChangeRecorder(id.conversationId, id.sendId,
          link.repositoryPath), failed: false }
        recorders.set(key, record)
      }
      if (!record.failed) try { record.recorder.observe(event) }
      catch (cause) {
        record.failed = true
        options.report(cause, id.conversationId)
      }
    },
    async finish(id: Identity) {
      const key = keyOf(id)
      const record = recorders.get(key)
      recorders.delete(key)
      if (!record || record.failed) return null
      const row = await record.recorder.finish(linked(id).modelDirectory)
      if (row !== null) await saveRow(id, row)
      return row
    },
    async undo(id: Identity) {
      const key = keyOf(id)
      if (undoing.has(key)) throw { source: "chat_workspace", operation: "file_undo",
        type: "state_error", message: "Undo is already running for this Send",
        data: [id], causes: [] }
      undoing.add(key)
      try {
        const link = linked(id)
        const path = join(link.modelDirectory, "undo", ...partsFor(id), "manifest.json")
        await readFile(path)
        const update = async (phase: Update["phase"], row: unknown, result?: unknown) => {
          await saveRow(id, row)
          options.update({ ...id, phase, row, ...(result === undefined ? {} : { result }) })
        }
        await undoFileChanges({ directory: link.modelDirectory, ...id,
          repository: link.repositoryPath, executable: options.executable,
          onStart: row => update("start", row),
          onResult: (row, result) => update("result", row, result),
          onComplete: row => update("complete", row) })
        const confirmed = await confirmFileUndo(link.modelDirectory, id.conversationId,
          id.sendId, link.repositoryPath)
        await update("confirmed", confirmed)
        return { accepted: true, sendId: id.sendId }
      } finally { undoing.delete(key) }
    },
  }
}
