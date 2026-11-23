/** One SQLite transaction commits the root ID catalog and Chat Workspace link
 * deletion together. Caller has already staged BOTH directories while holding
 * exclusive conversation admission; neither owner can be lost independently.
 *
 * SQLite's multi-file rollback super-journal requires rollback journals (not
 * WAL) and a physical on-disk main database. Both stores enforce DELETE mode.
 */
import { isAbsolute, resolve } from "node:path"

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/
const sqlString = (value: string) => `'${value.replaceAll("'", "''")}'`

export async function deleteIndexedConversationPair(
  catalogDbPath: string, workspaceDbPath: string, conversationId: string): Promise<void> {
  if (!isAbsolute(catalogDbPath) || !isAbsolute(workspaceDbPath)
    || resolve(catalogDbPath) === resolve(workspaceDbPath)
    || !identifier.test(conversationId))
    throw Error("Invalid independent conversation stores or ID")
  // Resolve only when used by the Electron/Node process. A browser/Bun suite
  // that imports the Host's legacy-only adapter must not eagerly load a Node
  // SQLite native module it never invokes.
  const { DatabaseSync } = await import("node:sqlite")
  const database = new DatabaseSync(catalogDbPath, { timeout: 10000 })
  try {
    database.exec("PRAGMA busy_timeout = 10000")
    database.exec(`ATTACH DATABASE ${sqlString(resolve(workspaceDbPath))} AS workspace`)
    const main = database.prepare("PRAGMA main.journal_mode").get()
    const linked = database.prepare("PRAGMA workspace.journal_mode").get()
    if (main?.journal_mode !== "delete" || linked?.journal_mode !== "delete")
      throw Error("Two-store deletion requires SQLite rollback journals on BOTH databases")
    database.exec("BEGIN IMMEDIATE")
    try {
      const root = database.prepare("SELECT id FROM main.conversations WHERE id = ?").get(conversationId)
      const workspace = database.prepare("SELECT conversation_id FROM workspace.repository_links WHERE conversation_id = ?").get(conversationId)
      if (!root || !workspace) throw Error(`Conversation ${conversationId} is missing one ownership record`)
      const removedRoot = database.prepare("DELETE FROM main.conversations WHERE id=?").run(conversationId)
      const removedWorkspace = database.prepare("DELETE FROM workspace.repository_links WHERE conversation_id=?").run(conversationId)
      if (removedRoot.changes !== 1 || removedWorkspace.changes !== 1)
        throw Error(`Conversation ${conversationId} ownership changed during deletion`)
      database.exec("COMMIT")
    } catch (cause) { try { database.exec("ROLLBACK") } catch {} throw cause }
  } finally { database.close() }
}
