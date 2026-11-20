import { isAbsolute, resolve, basename, join, dirname } from "node:path"
import { readFile } from "node:fs/promises"

/** Native Session Public owns error normalization. The filesystem validator
 * receives its cause adapter, rather than importing the canonical runtime. */
type NormalizeError = (reason: unknown, context: {
  source: string; operation: string; data?: unknown[]
}) => unknown

/** Only these caller-authorized wire fields enter native path/permission
 * validation. Other Session capabilities (including plugin error contracts)
 * are deliberately unrelated to this validator's inputs. */
type SelectedAccess = {
  id: string
  filesystem_access: "read_only" | "read_write"
  network_access: "none" | "internet_client"
}
type ValidatedSend = {
  type: string
  id: string
  text: string
  images?: readonly { id: string; mime: string; size: number }[]
  conversation_id: string
  items: { model_id: string; access: string; reasoning_effort?: string }
}
type ValidationPaths = {
  workspace_path: string
  runtime_config_path: string
  conversation_db_directory: string
  protocol_registry_path: string
  access_options: readonly SelectedAccess[]
}

export function error(operation: string, type: string, message: string, data: unknown[] = []) {
  return { source: "desktop_session", operation, type, message, data, causes: [] }
}

export function validateInput(input: ValidatedSend, options: ValidationPaths):
  { access: SelectedAccess; directory: string; file: string; repositoryFile: string } {
  if (!input || input.type !== "send" || typeof input.id !== "string" || !input.id
    || typeof input.text !== "string" || (!input.text.trim() && !input.images?.length)
    || typeof input.conversation_id !== "string"
    || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(input.conversation_id)
    || !input.items || typeof input.items !== "object"
    || typeof input.items.model_id !== "string" || !input.items.model_id
    || typeof input.items.access !== "string" || !input.items.access
    || (input.items.reasoning_effort !== undefined
      && (typeof input.items.reasoning_effort !== "string" || !input.items.reasoning_effort))) {
    throw error("send", "validation_error", "Invalid UI Send or conversation owner")
  }
  if (![options.workspace_path, options.runtime_config_path,
    options.conversation_db_directory, options.protocol_registry_path].every(
    value => typeof value === "string" && isAbsolute(value) && !value.includes("\0"),
  )) throw error("send", "configuration_error", "Session paths must be absolute")
  if (!Array.isArray(options.access_options)
    || options.access_options.some(entry => !entry || typeof entry.id !== "string"
      || (entry.network_access !== "none" && entry.network_access !== "internet_client")
      || (entry.filesystem_access !== "read_write" && entry.filesystem_access !== "read_only")))
    throw error("send", "configuration_error", "Invalid access options")
  const access = options.access_options.find(entry => entry.id === input.items.access)
  if (!access || options.access_options.filter(entry => entry.id === input.items.access).length !== 1)
    throw error("send", "validation_error", "Unknown or ambiguous UI access selection",
      [{ access: input.items.access }])
  // V2 native PSEC does not implement a read-only workspace. Never broaden it.
  if (access.filesystem_access !== "read_write")
    throw error("send", "permission_denied", "Read-only filesystem access cannot be enforced by Session V2")
  const directory = join(resolve(options.conversation_db_directory),
    basename(resolve(options.workspace_path)), input.conversation_id)
  return { access, directory, file: "conversation.db", repositoryFile: join(directory, "repo.json") }
}

/** Desktop owns metadata. Session only verifies the selected permission matches
 * the durable owner; it does not overwrite or reinterpret repo.json.
 */
export async function checkAccess(repositoryFile: string, workspace: string,
  access: SelectedAccess, normalizeError: NormalizeError): Promise<string> {
  let raw: string
  try { raw = await readFile(repositoryFile, "utf8") }
  catch (cause) { throw normalizeError(cause, {
    source: "desktop_session", operation: "read_access", data: [{ path: repositoryFile }],
  }) }
  let parsed: unknown
  try { parsed = JSON.parse(raw) }
  catch (cause) { throw normalizeError(cause, {
    source: "desktop_session", operation: "read_access", data: [{ path: repositoryFile }],
  }) }
  const record = parsed && typeof parsed === "object" && !Array.isArray(parsed)
    ? parsed as Record<string, unknown> : null
  const repo = record?.repository && typeof record.repository === "object"
    && !Array.isArray(record.repository) ? record.repository as Record<string, unknown> : null
  if (!repo || typeof repo.path !== "string"
    || resolve(repo.path).toLowerCase() !== resolve(workspace).toLowerCase()
    || repo.access !== access.id
    || repo.network_access !== access.network_access
    || repo.filesystem_access !== access.filesystem_access)
    throw error("check_access", "permission_denied",
      "Selected UI permission is not the saved conversation permission",
      [{ path: repositoryFile, selected_access: access.id }])
  // The current physical SQLite file belongs to the durable conversation
  // owner, not to Session or to a vendor. Older repo.json files have no field.
  let file: unknown = record?.database_file ?? "conversation.db"
  // The pointer is independent of repo.json because native Session holds
  // repo.json leased for the whole request. SQLite failover can therefore
  // publish an atomic owner switch while events are still arriving.
  const pointerPath = join(dirname(repositoryFile), "database_owner.json")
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
    catch (cause) { throw { ...error("check_access", "validation_error", "Invalid database owner pointer JSON",
      [{ path: pointerPath, payload: pointer }]), causes: [normalizeError(cause, {
        source: "desktop_session", operation: "parse_database_owner",
      })] } }
    if (!current || typeof current !== "object" || Array.isArray(current)
      || !("database_file" in current)) throw error("check_access", "validation_error",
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
    throw error("check_access", "validation_error", "Invalid conversation database filename",
      [{ path: repositoryFile }])
  return file
}
