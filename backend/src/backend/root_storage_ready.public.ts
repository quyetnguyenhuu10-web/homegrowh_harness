/** Root owns the migration marker in its own catalog.sqlite. The remote Chat
 * Backend must never read or mount this file merely to validate a link. */
import { lstat } from "node:fs/promises"
import { isAbsolute } from "node:path"
import { DatabaseSync } from "node:sqlite"

const fault = (message: string, data: unknown[] = [], cause?: unknown) => ({
  source: "backend", operation: "root_catalog_storage", type: "configuration_error",
  message, data,
  causes: cause === undefined ? [] : [{
    source: "backend", operation: "root_catalog_sqlite", type: "system_error",
    message: cause instanceof Error ? cause.message : String(cause), data: [], causes: [],
  }],
})

/** Read-only cutover barrier. Neither creates SQLite files nor queries Chat
 * workspace.sqlite. The Root catalog's migration receipt remains authoritative
 * for whether legacy conversation identities have been migrated. */
export async function requireRootCatalogReady(catalogDbPath: string): Promise<void> {
  if (typeof catalogDbPath !== "string" || !isAbsolute(catalogDbPath))
    throw fault("Root catalog SQLite path must be absolute")
  try {
    const entry = await lstat(catalogDbPath)
    if (!entry.isFile() || entry.isSymbolicLink())
      throw fault("Root catalog SQLite path is not a regular file",
        [{ catalogDbPath }])
  } catch (cause) {
    if (cause && typeof cause === "object" && "code" in cause && cause.code === "ENOENT")
      throw fault("Migrated Root catalog is missing; run the offline migration",
        [{ catalogDbPath }])
    throw cause
  }
  let database: DatabaseSync | undefined
  try {
    database = new DatabaseSync(catalogDbPath, { readOnly: true, timeout: 5_000 })
    // Created by the one-time split migration even when no conversations exist.
    database.prepare("SELECT id, source_path FROM legacy_migration_receipts LIMIT 1").all()
    database.prepare("SELECT id FROM conversations LIMIT 1").all()
  } catch (cause) {
    throw fault("Root catalog has no completed split-migration receipt",
      [{ catalogDbPath }], cause)
  } finally { database?.close() }
}
