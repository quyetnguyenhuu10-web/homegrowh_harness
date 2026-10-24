import { readFile, stat } from "node:fs/promises"
import { join } from "node:path"

const FIRST_USER = "SELECT data_json FROM events WHERE type = 'user_message' ORDER BY row_position ASC LIMIT 1"

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Read an existing conversation DB without creating or modifying it. */
export async function firstUserMessage(conversationDirectory: string): Promise<string | null> {
  let filename: unknown = "conversation.db"
  try {
    const pointer: unknown = JSON.parse(await readFile(join(conversationDirectory, "database_owner.json"), "utf8"))
    if (!object(pointer)) throw new TypeError("Invalid active database pointer")
    filename = pointer.database_file
  } catch (cause) {
    if (!(object(cause) && cause.code === "ENOENT")) throw cause
    const metadata: unknown = JSON.parse(await readFile(join(conversationDirectory, "repo.json"), "utf8"))
    if (object(metadata) && metadata.database_file !== undefined) filename = metadata.database_file
  }
  if (typeof filename !== "string" || !filename || filename.length > 255
    || filename === "." || filename === ".." || /^(?:repo\.json|database_owner\.json)$/i.test(filename)
    || /[\\/<>:"|?*]/.test(filename) || filename.split("").some(char => char.charCodeAt(0) < 32)
    || /[. ]$/.test(filename)
    || /(?:-wal|-shm|-journal)$/i.test(filename)
    || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(filename))
    throw new TypeError("Invalid database filename in conversation metadata")
  const file = join(conversationDirectory, filename)
  try {
    const info = await stat(file)
    if (!info.isFile()) throw new TypeError("Conversation database path is not a file: " + file)
  } catch (cause) {
    if (object(cause) && cause.code === "ENOENT") return null
    throw cause
  }

  // Select the runtime's read-only SQLite driver explicitly. Bun does not
  // implement node:sqlite; this is not a fallback after an I/O failure.
  const connection = process.versions.bun
    ? new (await import("bun:sqlite")).Database(file, { readonly: true })
    : new (await import("node:sqlite")).DatabaseSync(file, { readOnly: true })
  const statement = connection.prepare(FIRST_USER)
  try {
    const row: unknown = statement.get()
    if (row === undefined || row === null) return null
    if (!object(row) || typeof row.data_json !== "string")
      throw new TypeError("First user row has invalid data_json")
    const data: unknown = JSON.parse(row.data_json)
    if (!object(data) || typeof data.content !== "string")
      throw new TypeError("First user message has invalid content")
    return data.content
  } finally {
    if ("finalize" in statement) statement.finalize()
    connection.close()
  }
}
