import { isAbsolute, resolve, basename, join, dirname } from "node:path"
import { readFile } from "node:fs/promises"

/** Native Session Public owns error normalization. The filesystem validator
 * receives its cause adapter, rather than importing the canonical runtime. */
type NormalizeError = (reason: unknown, context: {
  source: string; operation: string; data?: unknown[]
}) => unknown

type ValidatedSend = {
  type: string
  id: string
  text: string
  images?: readonly { id: string; mime: string; size: number }[]
  conversation_id: string
  items: { model_id: string; reasoning_effort?: string }
}
type ValidationPaths = {
  workspace_path: string
  runtime_config_path: string
  conversation_db_directory: string
  conversation_directory?: string
  protocol_registry_path: string
}

export function error(operation: string, type: string, message: string, data: unknown[] = []) {
  return { source: "desktop_session", operation, type, message, data, causes: [] }
}

export function validateInput(input: ValidatedSend, options: ValidationPaths):
  { directory: string; file: string } {
  if (!input || input.type !== "send" || typeof input.id !== "string" || !input.id
    || typeof input.text !== "string" || (!input.text.trim() && !input.images?.length)
    || typeof input.conversation_id !== "string"
    || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(input.conversation_id)
    || !input.items || typeof input.items !== "object"
    || typeof input.items.model_id !== "string" || !input.items.model_id
    || (input.items.reasoning_effort !== undefined
      && (typeof input.items.reasoning_effort !== "string" || !input.items.reasoning_effort))) {
    throw error("send", "validation_error", "Invalid UI Send or conversation owner")
  }
  if (![options.workspace_path, options.runtime_config_path,
    options.conversation_db_directory, options.protocol_registry_path].every(
    value => typeof value === "string" && isAbsolute(value) && !value.includes("\0"),
  )) throw error("send", "configuration_error", "Session paths must be absolute")
  const directory = options.conversation_directory === undefined
    ? join(resolve(options.conversation_db_directory), basename(resolve(options.workspace_path)), input.conversation_id)
    : resolve(options.conversation_directory)
  if (options.conversation_directory !== undefined && (
    !isAbsolute(options.conversation_directory)
    || basename(directory) !== input.conversation_id
    || dirname(directory) !== resolve(options.conversation_db_directory)))
    throw error("send", "configuration_error", "Conversation DB path must identify this flat owner")
  return { directory, file: "conversation.db" }
}

/** Session owns only its flat history database path. Repository links and
 * permission metadata (repo.json) are exclusively Chat Workspace state. */
export async function resolveConversationDatabaseFile(conversationDirectory: string,
  normalizeError: NormalizeError): Promise<string> {
  let file: unknown = "conversation.db"
  const pointerPath = join(conversationDirectory, "database_owner.json")
  let pointer: string | undefined
  try { pointer = await readFile(pointerPath, "utf8") }
  catch (cause) {
    if (!cause || typeof cause !== "object" || !("code" in cause)
      || cause.code !== "ENOENT") throw normalizeError(cause, {
        source: "desktop_session", operation: "read_database_owner", data: [{ path: pointerPath }],
      })
  }
  if (pointer !== undefined) {
    let current: unknown
    try { current = JSON.parse(pointer) }
    catch (cause) { throw { ...error("read_database_owner", "validation_error", "Invalid database owner pointer JSON",
      [{ path: pointerPath, payload: pointer }]), causes: [normalizeError(cause, {
        source: "desktop_session", operation: "parse_database_owner",
      })] } }
    if (!current || typeof current !== "object" || Array.isArray(current)
      || !("database_file" in current)) throw error("read_database_owner", "validation_error",
      "Database owner pointer has no filename", [{ path: pointerPath }])
    file = current.database_file
  }
  if (typeof file !== "string" || file.length < 1 || file.length > 255
    || file === "." || file === ".."
    || /^(?:repo\.json|database_owner\.json)$/i.test(file)
    || /[\\/<>:"|?*]/.test(file)
    || [...file].some(character => character.charCodeAt(0) <= 0x1f)
    || /[. ]$/.test(file)
    || /(?:-wal|-shm|-journal)$/i.test(file)
    || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(file))
    throw error("read_database_owner", "validation_error", "Invalid conversation database filename",
      [{ path: pointerPath }])
  return file
}
