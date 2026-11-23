/** Production cutover gate. Only the migrated SQLite indices are consulted:
 * reading legacy repository trees during startup would resurrect old owners
 * or silently create a second source of truth. The offline migration tool is
 * the only code allowed to inspect the old layout.
 */
import { lstat, readdir } from "node:fs/promises"
import { dirname, isAbsolute, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { error } from "@hh/desktop-protocol"
import { normalize_error } from "@hh/error-contract"

const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/

/** Chat must inspect only its own SQLite file. Root's catalog.sqlite may be
 * on another machine; the trusted Root catalog is compared over HTTP below. */
export async function requireWorkspaceStorageReady(workspaceDbPath: string, initializeEmpty = false): Promise<void> {
  if (!isAbsolute(workspaceDbPath))
    throw error("workspace_storage", "Chat Workspace SQLite path must be absolute")
  try {
    const entry = await lstat(workspaceDbPath)
    if (!entry.isFile() || entry.isSymbolicLink())
      throw error("workspace_storage", "Chat Workspace SQLite path is not a regular file",
        [{ path: workspaceDbPath }])
  } catch (cause) {
    if (cause && typeof cause === "object" && "code" in cause && cause.code === "ENOENT") {
      if (initializeEmpty) {
        let entries
        try { entries = await readdir(dirname(workspaceDbPath)) }
        catch (readError) {
          if ((readError as NodeJS.ErrnoException).code === "ENOENT") return
          throw readError
        }
        if (entries.length === 0) return
      }
      throw error("workspace_storage", "Chat Workspace index is missing from its metadata directory",
        [{ workspaceDbPath }])
    }
    throw cause
  }
  let workspace: DatabaseSync | undefined
  try {
    workspace = new DatabaseSync(workspaceDbPath, { readOnly: true, timeout: 5000 })
    const rows = workspace.prepare("SELECT conversation_id FROM repository_links").all()
    const ids = new Set<string>()
    for (const row of rows) {
      if (typeof row.conversation_id !== "string" || !idPattern.test(row.conversation_id)
        || ids.has(row.conversation_id))
        throw error("workspace_storage", "Chat Workspace contains an invalid or duplicate conversation ID")
      ids.add(row.conversation_id)
    }
  } catch (cause) {
    if (cause && typeof cause === "object" && "operation" in cause
      && cause.operation === "workspace_storage") throw cause
    throw { ...error("workspace_storage", "Migrated Chat Workspace SQLite index is invalid"),
      causes: [normalize_error(cause, { source: "chat_workspace", operation: "workspace_storage" })] }
  } finally { workspace?.close() }
}

/** Both sides expose *identity*, not physical DB paths. Compare their complete
 * committed ID sets before Chat admits a Send; never open Root's SQLite. */
export function requireWorkspaceCatalogMatch(
  workspaceIds: readonly string[], rootIds: readonly string[]): void {
  const local = new Set<string>()
  for (const id of workspaceIds) {
    if (typeof id !== "string" || !idPattern.test(id) || local.has(id))
      throw error("workspace_storage", "Invalid or duplicated Chat Workspace conversation ID")
    local.add(id)
  }
  const root = new Set<string>()
  for (const id of rootIds) {
    if (typeof id !== "string" || !idPattern.test(id) || root.has(id))
      throw error("workspace_storage", "Invalid or duplicated Root conversation ID")
    root.add(id)
  }
  for (const id of local)
    if (!root.has(id))
      throw error("workspace_storage", "Chat Workspace link has no matching Root conversation",
        [{ conversationId: id }])
  for (const id of root)
    if (!local.has(id))
      throw error("workspace_storage", "Root conversation is missing a Chat Workspace link",
        [{ conversationId: id }])
}

/** Fail closed if either owner is absent or not a completed split index.
 * The migration tool creates legacy_migration_receipts even for an empty
 * installation, so an empty root must be explicitly initialized first.
 */
export async function requireSplitStorageReady(catalogDbPath: string, workspaceDbPath: string): Promise<void> {
  if (!isAbsolute(catalogDbPath) || !isAbsolute(workspaceDbPath)
    || resolve(catalogDbPath) === resolve(workspaceDbPath))
    throw error("workspace_storage", "Root and Chat Workspace require different absolute SQLite paths")

  for (const path of [catalogDbPath, workspaceDbPath]) {
    try {
      const entry = await lstat(path)
      if (!entry.isFile() || entry.isSymbolicLink())
        throw error("workspace_storage", "Migrated SQLite path is not a regular file", [{ path }])
    } catch (cause) {
      if (cause && typeof cause === "object" && "code" in cause && cause.code === "ENOENT")
        throw error("workspace_storage", "Split conversation storage is missing; run the offline migration before starting Backend",
          [{ catalogDbPath, workspaceDbPath, missing: path }])
      throw cause
    }
  }

  let catalog: DatabaseSync | undefined
  let workspace: DatabaseSync | undefined
  try {
    catalog = new DatabaseSync(catalogDbPath, { readOnly: true, timeout: 5000 })
    workspace = new DatabaseSync(workspaceDbPath, { readOnly: true, timeout: 5000 })
    // The receipt table is the explicit migration marker; merely finding a
    // SQLite file never means that all old conversations were imported.
    catalog.prepare("SELECT id, source_path FROM legacy_migration_receipts LIMIT 1").all()
    const rootIds = catalog.prepare("SELECT id FROM conversations").all()
    const workspaceIds = workspace.prepare("SELECT conversation_id FROM repository_links").all()
    const ids = new Set<string>()
    for (const row of rootIds) {
      if (typeof row.id !== "string" || !idPattern.test(row.id))
        throw error("workspace_storage", "Root catalog contains an invalid conversation ID")
      ids.add(row.id)
    }
    for (const row of workspaceIds) {
      if (typeof row.conversation_id !== "string" || !ids.delete(row.conversation_id))
        throw error("workspace_storage", "Chat Workspace link has no matching root conversation",
          [{ conversationId: row.conversation_id }])
    }
    if (ids.size)
      throw error("workspace_storage", "Root conversations are missing Chat Workspace links",
        [{ conversationIds: [...ids] }])
  } catch (cause) {
    if (cause && typeof cause === "object" && "operation" in cause && cause.operation === "workspace_storage")
      throw cause
    throw { ...error("workspace_storage", "Split conversation indices are invalid or incomplete; run the offline migration"),
      causes: [normalize_error(cause, { source: "chat_workspace", operation: "workspace_storage" })] }
  } finally {
    workspace?.close()
    catalog?.close()
  }
}
