import type { InverseEdit, UndoEdit, UndoOutcome } from "./types.js"
import { errorEnvelope, failure, nonempty, object } from "./error.js"
function validateEdits(edits: readonly UndoEdit[]): void {
  if (!Array.isArray(edits)) throw failure("undo", "Edits must be an array")
  for (const edit of edits) {
    if (!object(edit)) throw failure("undo", "Edit must be an object")
    nonempty(edit.path, "undo")
    if (typeof edit.oldContent !== "string" || typeof edit.newContent !== "string" || typeof edit.done !== "boolean")
      throw failure("undo", "Invalid confirmed edit")
  }
}
/** Explicit selection only, no automatic retry. Output is reverse execution order. */
export function planInverseEdits(edits: readonly UndoEdit[], selectedIndexes?: readonly number[]): InverseEdit[] {
  validateEdits(edits)
  if (selectedIndexes !== undefined && (!Array.isArray(selectedIndexes) || selectedIndexes.some(index => !Number.isSafeInteger(index)
    || index < 0 || index >= edits.length || edits[index].done) || new Set(selectedIndexes).size !== selectedIndexes.length))
    throw failure("plan_inverse", "Selection must identify unique unfinished edits")
  const selected = selectedIndexes === undefined ? null : new Set(selectedIndexes)
  return edits.flatMap((edit, editIndex) => !edit.done && (!selected || selected.has(editIndex))
    ? [{ editIndex, path: edit.path, oldContent: edit.newContent, newContent: edit.oldContent }] : []).reverse()
}
/** Apply one correlated native outcome without mutating the supplied manifest. */
export function applyUndoResult(edits: readonly UndoEdit[], planned: InverseEdit, outcome: UndoOutcome): UndoEdit[] {
  validateEdits(edits)
  if (!object(planned) || !Number.isSafeInteger(planned.editIndex)) throw failure("apply_undo", "Invalid planned edit")
  const edit = edits[planned.editIndex]
  if (!edit || edit.done || planned.path !== edit.path || planned.oldContent !== edit.newContent || planned.newContent !== edit.oldContent)
    throw failure("apply_undo", "Plan does not match an unfinished confirmed edit", [], "state_error")
  if (!object(outcome) || outcome.path !== planned.path || typeof outcome.ok !== "boolean"
    || (outcome.ok ? outcome.error !== null : !errorEnvelope(outcome.error)))
    throw failure("apply_undo", "Native outcome is missing or inconsistent with its planned edit", [{ planned, outcome }],
      "validation_error", object(outcome) && errorEnvelope(outcome.error) ? [outcome.error] : [])
  return edits.map((item, index) => ({ ...item, done: item.done || index === planned.editIndex && outcome.ok }))
}
