export type LedgerError = {
  source: string; operation: string; type: string; message: string
  data: unknown[]; causes: LedgerError[]
}
/** Paths are opaque canonical identities supplied by the caller, not authorization. */
export type FileOperation = { kind: "edit"; path: string; oldContent: string; newContent: string }
  | { kind: "write"; path: string; content: string }
export type ChangeBatch = { id: string; order: number; operations: readonly FileOperation[] }
export type FileChange = { path: string; edits: number; additions: number; deletions: number }
export type UndoEdit = { path: string; oldContent: string; newContent: string; done: boolean }
export type InverseEdit = { editIndex: number; path: string; oldContent: string; newContent: string }
export type ChangeSnapshot = { files: FileChange[]; edits: UndoEdit[] }
export type UndoOutcome = { path: string; ok: boolean; error: LedgerError | null }
