import { createFileChangeLedger, planInverseEdits, applyUndoResult } from "@hh/file-change-ledger"
import { is_hh_error, normalize_error } from "@hh/error-contract"
import { createFileUndoOwner } from "./file_undo.shared_leaf.js"

/** Stable Public File Undo API; native rollback and manifest logic has one
 * implementation, also composed by the Workspace Host Public owner. */
export const { createFileChangeRecorder, undoFileChanges, confirmFileUndo } =
  createFileUndoOwner({ createFileChangeLedger, planInverseEdits, applyUndoResult,
    is_hh_error, normalize_error })
