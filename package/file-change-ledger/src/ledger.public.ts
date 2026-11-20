import type { ChangeBatch, ChangeSnapshot, FileChange, FileOperation, UndoEdit } from "./types.js"
import { failure, nonempty, object } from "./error.js"

/** Counts supplied operation content, NOT a filesystem/Git diff. */
const contentLines = (text: string): number => {
  if (!text) return 0
  const lines = text.replaceAll("\r\n", "\n").split("\n")
  return lines.length - (lines.at(-1) === "" ? 1 : 0)
}
function validateOperation(value: FileOperation) {
  if (!object(value)) throw failure("register", "Operation must be an object")
  nonempty(value.path, "register")
  if (value.kind === "edit" ? typeof value.oldContent !== "string" || typeof value.newContent !== "string"
    : value.kind !== "write" || typeof value.content !== "string")
    throw failure("register", "Invalid file operation")
}

/** One caller-owned ledger. Only explicit successful outcomes enter its snapshot. */
export function createFileChangeLedger() {
  const batches = new Map<string, { batch: ChangeBatch; outcomes?: boolean[] }>()
  const orders = new Map<number, string>()
  return {
    register(batch: ChangeBatch): void {
      if (!object(batch)) throw failure("register", "Batch must be an object")
      nonempty(batch.id, "register")
      if (!Number.isSafeInteger(batch.order) || batch.order < 0 || !Array.isArray(batch.operations))
        throw failure("register", "Batch requires an explicit nonnegative order and operation array")
      batch.operations.forEach(validateOperation)
      const normalized: ChangeBatch = { id: batch.id, order: batch.order, operations: batch.operations.map(operation => operation.kind === "write"
        ? { kind: "write", path: operation.path, content: operation.content }
        : { kind: "edit", path: operation.path, oldContent: operation.oldContent, newContent: operation.newContent }) }
      const existing = batches.get(batch.id)
      if (existing && JSON.stringify(existing.batch) !== JSON.stringify(normalized))
        throw failure("register", "Batch identity already owns different operations", [{ id: batch.id }], "state_error")
      if (orders.has(batch.order) && orders.get(batch.order) !== batch.id)
        throw failure("register", "Execution order already belongs to another batch", [{ order: batch.order }], "state_error")
      if (existing) return
      batches.set(batch.id, { batch: normalized })
      orders.set(batch.order, batch.id)
    },
    settle(id: string, outcomes: readonly boolean[]): boolean {
      nonempty(id, "settle")
      const entry = batches.get(id)
      if (!entry) throw failure("settle", "Unknown batch identity", [{ id }], "state_error")
      if (!Array.isArray(outcomes) || outcomes.length !== entry.batch.operations.length || outcomes.some(value => typeof value !== "boolean"))
        throw failure("settle", "Every requested operation requires one explicit boolean outcome", [{ id }])
      if (entry.outcomes) {
        if (entry.outcomes.some((value, index) => value !== outcomes[index]))
          throw failure("settle", "Replay contradicts the confirmed batch", [{ id }], "state_error")
        return false
      }
      entry.outcomes = [...outcomes]
      return true
    },
    snapshot(): ChangeSnapshot {
      const files = new Map<string, FileChange>(), edits: UndoEdit[] = []
      for (const { batch, outcomes } of [...batches.values()].sort((a, b) => a.batch.order - b.batch.order)) {
        if (!outcomes) continue
        batch.operations.forEach((operation, index) => {
          if (!outcomes[index]) return
          const file = files.get(operation.path) ?? { path: operation.path, edits: 0, additions: 0, deletions: 0 }
          file.edits++
          if (operation.kind === "write") file.additions += contentLines(operation.content)
          else {
            file.additions += contentLines(operation.newContent); file.deletions += contentLines(operation.oldContent)
            edits.push({ path: operation.path, oldContent: operation.oldContent, newContent: operation.newContent, done: false })
          }
          files.set(operation.path, file)
        })
      }
      return { files: [...files.values()], edits }
    },
  }
}
