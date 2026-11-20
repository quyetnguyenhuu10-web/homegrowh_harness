import { lstat, mkdir, readFile, rm, realpath, stat } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import type { ProtocolError as HHError, Conversation, Access, FilesystemMode } from "@hh/desktop-protocol/types"

export type ConversationOwner = Conversation & { directory: string; repositoryFile: string; databaseFile: string }
/** The Public owner supplies storage capabilities. Catalog only validates and
 * projects repository metadata; no foreign conversation owner is loaded here. */
export type ConversationCatalogReader = (databaseRoot: string,
  normalizeError: (cause: unknown, context: { source: string; operation: string; data?: unknown[] }) => HHError)
  => Promise<readonly { repo: string; conversation_ids: string[];
    first_user_messages: Record<string, string | null> }[]>
export type ConversationCreator = (workspace: string, id: string, databaseRoot: string, extensionId?: string)
  => Promise<{ conversation_id: string; conversation_db_path: string; repo_json_path: string }>

/** The Public owner supplies the canonical protocol and native-lock services.
 * No foreign SDK implementation is loaded from this private repository owner. */
export type CatalogPorts = {
  error(operation: string, message: string, data?: unknown[]): HHError
  object(value: unknown): value is Record<string, unknown>
  filesystemModes: readonly FilesystemMode[]
  normalizeError(cause: unknown, context: { source: string; operation: string; data?: unknown[] }): HHError
  isFileLockContention(cause: unknown): boolean
  createNativeFileLockClient(options: { executable: string; args: readonly string[]; source: string }): {
    open(path: string): Promise<LockedFile>
  }
}
type LockedFile = {
  read(): Promise<string>
  write(text: string): Promise<void>
  restore(): Promise<void>
  commit(): Promise<void>
  close(): Promise<void>
}
export type SendPermissionSelection = {
  access: Access
  filesystemMode?: FilesystemMode
  hostLoopback?: boolean
  readOnlyFolders?: readonly string[]
}

/** The native lease FIFO belongs to this particular Public-owned catalog. */
export function createCatalog(ports: CatalogPorts) {
const { error, object, filesystemModes, isFileLockContention, createNativeFileLockClient,
  normalizeError: normalize_error } = ports

async function ownerDatabaseFile(directory: string, metadata: Record<string, unknown>): Promise<string> {
  let filename: unknown = metadata.database_file ?? "conversation.db"
  try {
    const pointer: unknown = JSON.parse(await readFile(join(directory, "database_owner.json"), "utf8"))
    if (!object(pointer)) throw error("catalog", "Invalid active database pointer", [{ directory }])
    filename = pointer.database_file
  } catch (cause) {
    if (!(object(cause) && cause.code === "ENOENT")) throw cause
  }
  if (typeof filename !== "string" || filename.length < 1 || filename.length > 255
    || filename === "." || filename === ".." || /^(?:repo\.json|database_owner\.json)$/i.test(filename)
    || /[\\/<>:"|?*]/.test(filename) || filename.split("").some(char => char.charCodeAt(0) < 32)
    || /[. ]$/.test(filename)
    || /(?:-wal|-shm|-journal)$/i.test(filename)
    || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(filename))
    throw error("catalog", "Unsafe conversation database filename", [{ directory, filename }])
  return filename
}
async function readCatalog(databaseRoot: string, listConversations: ConversationCatalogReader): Promise<ConversationOwner[]> {
  await mkdir(databaseRoot, { recursive: true })
  const groups = await listConversations(databaseRoot, normalize_error)
  const owners: ConversationOwner[] = []
  for (const group of groups) for (const id of group.conversation_ids) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(id)) throw error("catalog", "Invalid stored conversation ID")
    const directory = join(databaseRoot, group.repo, id), repositoryFile = join(directory, "repo.json")
    const document: unknown = JSON.parse(await readFile(repositoryFile, "utf8"))
    if (!object(document) || document.conversation_id !== id || !object(document.repository)
      || typeof document.repository.path !== "string") throw error("catalog", "Invalid conversation metadata", [{ repositoryFile }])
    if (owners.some(owner => owner.id === id)) throw error("catalog", "Conversation ID is ambiguous across repositories", [{ id }])
    const vendor = document.chat_vendor
    if (vendor !== undefined && (!object(vendor) || typeof vendor.extension_id !== "string"
      || !/^[a-z][a-z0-9-]{0,79}$/.test(vendor.extension_id)
      || Object.keys(vendor).some(key => key !== "extension_id")))
      throw error("catalog", "Invalid conversation vendor metadata", [{ repositoryFile }])
    const chat_vendor = vendor === undefined ? undefined : { extension_id: (vendor as { extension_id: string }).extension_id }
    const storedTitle = "title" in document ? document.title : undefined
    if (storedTitle !== undefined && (typeof storedTitle !== "string" || !storedTitle.trim()
      || storedTitle.length > 100 || storedTitle.includes("\0")))
      throw error("catalog", "Invalid conversation title", [{ repositoryFile }])
    owners.push({ id, directory, repositoryFile, ...(chat_vendor ? { chat_vendor } : {}), databaseFile: await ownerDatabaseFile(directory, document), repositoryPath: resolve(document.repository.path),
      title: (typeof storedTitle === "string" ? storedTitle.trim() : "")
        || group.first_user_messages[id]?.trim().slice(0, 100) || "Cuộc trò chuyện mới" })
  }
  return owners
}
async function createConversation(addRepo: ConversationCreator, databaseRoot: string,
  workspace: string, id = "new", extensionId?: string): Promise<ConversationOwner> {
  const managed = await addRepo(resolve(workspace), id, databaseRoot, extensionId)
  return { id: managed.conversation_id, directory: managed.conversation_db_path,
    ...(extensionId ? { chat_vendor: { extension_id: extensionId } } : {}),
    repositoryFile: managed.repo_json_path, databaseFile: "conversation.db", repositoryPath: resolve(workspace), title: "Cuộc trò chuyện mới" }
}

async function renameConversation(owner: ConversationOwner, title: string, executable: string): Promise<string> {
  const nextTitle = title.trim()
  if (!nextTitle || nextTitle.length > 100 || nextTitle.includes("\0"))
    throw error("rename_conversation", "Conversation title must contain 1 to 100 characters")
  let locked: Awaited<ReturnType<typeof lockFile>> | undefined
  try {
    locked = await lockFile(owner.repositoryFile, executable)
    const document: unknown = JSON.parse(await locked.read())
    if (!object(document) || document.conversation_id !== owner.id || !object(document.repository)
      || typeof document.repository.path !== "string" || resolve(document.repository.path) !== owner.repositoryPath)
      throw error("rename_conversation", "Conversation metadata no longer matches its owner", [{ repositoryFile: owner.repositoryFile }])
    const updated = { ...document, title: nextTitle }
    await locked.write(JSON.stringify(updated, null, 2) + "\n")
    await locked.commit()
    await locked.close()
    locked = undefined
    return nextTitle
  } catch (cause) {
    if (locked) {
      try { await locked.close() } catch (closeCause) {
        throw { ...normalize_error(cause, { source: "desktop", operation: "rename_conversation" }), causes: [
          normalize_error(cause, { source: "desktop", operation: "rename_conversation" }),
          normalize_error(closeCause, { source: "desktop", operation: "rename_conversation" }),
        ] }
      }
    }
    if (isFileLockContention(cause)) throw {
      ...error("rename_conversation", "Hội thoại đang được một phiên khác sử dụng. Vui lòng thử lại sau.",
        [{ repositoryFile: owner.repositoryFile }]),
      causes: [normalize_error(cause, { source: "desktop", operation: "rename_conversation" })],
    }
    throw normalize_error(cause, { source: "desktop", operation: "rename_conversation",
      data: [{ repositoryFile: owner.repositoryFile }] })
  }
}

/** Caller has fenced this owner and drained its own Session/writer operations.
 * A native repo.json lease (not the persisted pending marker) proves whether
 * another process still owns the conversation.
 */
async function removeConversation(databaseRoot: string, owner: ConversationOwner, executable: string): Promise<void> {
  const root = resolve(databaseRoot), directory = resolve(owner.directory)
  const parts = relative(root, directory).split(sep)
  if (parts.length !== 2 || parts.some(part => !part || part === "." || part === "..")
    || parts[1] !== owner.id || basename(directory) !== owner.id
    || resolve(owner.repositoryFile) !== join(directory, "repo.json"))
    throw error("delete_conversation", "Conversation path is outside its storage owner", [{ directory }])
  try {
    // Never follow a replaced repository/conversation junction into a workspace.
    for (const path of [root, dirname(directory), directory]) {
      const info = await lstat(path)
      if (!info.isDirectory() || info.isSymbolicLink())
        throw error("delete_conversation", "Conversation storage is not a real directory", [{ path }])
    }
    const locked = await lockFile(owner.repositoryFile, executable)
    try {
      const document: unknown = JSON.parse(await locked.read())
      if (!object(document) || document.conversation_id !== owner.id || !object(document.repository)
        || typeof document.repository.path !== "string" || resolve(document.repository.path) !== owner.repositoryPath)
        throw error("delete_conversation", "Conversation metadata no longer matches its owner")
      // The previous Session may have crashed with access=pending on disk.
      // Acquiring the exclusive native handle proves that no live lease remains.
    } finally { await locked.close() }
    await rm(directory, { recursive: true })
  } catch (cause) {
    if (isFileLockContention(cause)) throw {
      ...error("delete_conversation", "Hội thoại đang được một phiên khác sử dụng. Hãy dừng phiên trước khi xóa.", [{ directory }]),
      causes: [normalize_error(cause, { source: "desktop", operation: "delete_conversation" })],
    }
    throw normalize_error(cause, { source: "desktop", operation: "delete_conversation", data: [{ directory }] })
  }
}

// Repository metadata and its native permission lease share one owner.
/** Caller holds this native repo.json handle from before register until close.
 * Permission is an explicit user choice; it is committed BEFORE the Session
 * verifies it. Pending is provisional and rolls back on close/normal EOF.
 */
async function saveAccess(file: string, workspace: string, choice: Access, executable: string): Promise<void> {
  const locked = await lockFile(file, executable)
  await withCleanup(locked, async () => {
    const document = repository(await locked.read(), workspace, file)
    document.repository = { ...document.repository, access: choice.id,
      filesystem_access: choice.filesystem_access, network_access: choice.network_access }
    await locked.write(`${JSON.stringify(document, null, 2)}\n`)
    await locked.commit()
  })
}
/** The native lease temporarily marks access=pending; its committed network
 * fields still identify the permission until the owner closes the lease.
 * Never default a malformed or unknown persisted permission to "none". */
async function readAccess(file: string, workspace: string, choices: readonly Access[], executable: string): Promise<Access> {
  const document = repository(await readLockedFile(file, executable), workspace, file)
  const saved = document.repository
  const selection = choices.find(choice => choice.network_access === saved.network_access
    && choice.filesystem_access === saved.filesystem_access
    && (saved.access === "pending" || choice.id === saved.access))
  if (!selection) throw error("read_access", "Persisted repository permission is invalid", [
    { file, access: saved.access, network_access: saved.network_access, filesystem_access: saved.filesystem_access },
  ])
  return selection
}
/** Filesystem policy is orthogonal to the legacy network-specific access ID.
 * Existing repo.json files default to workspace_rw_deny, never auto-grant.
 */
async function readFilesystemMode(file: string, workspace: string, executable: string): Promise<FilesystemMode> {
  const saved: unknown = repository(await readLockedFile(file, executable), workspace, file).repository.filesystem_mode
  if (saved === undefined) return "workspace_rw_deny"
  if (typeof saved === "string" && (filesystemModes as readonly string[]).includes(saved))
    return saved as FilesystemMode
  throw error("read_filesystem_mode", "Invalid saved filesystem mode", [{ file }])
}
async function saveFilesystemMode(file: string, workspace: string, mode: FilesystemMode,
  executable: string): Promise<void> {
  if (!(filesystemModes as readonly string[]).includes(mode))
    throw error("set_filesystem_mode", "Unknown filesystem mode")
  const locked = await lockFile(file, executable)
  await withCleanup(locked, async () => {
    const document = repository(await locked.read(), workspace, file)
    document.repository = { ...document.repository, filesystem_mode: mode }
    await locked.write(`${JSON.stringify(document, null, 2)}\n`)
    await locked.commit()
  })
}

/** Commit one Send's complete permission snapshot under ONE native lock.
 * Do not spawn a lock process/fsync independently for each field. Missing
 * fields are resolved from the same locked document, not stale UI defaults. */
async function saveSendPermissions(file: string, workspace: string,
  selection: SendPermissionSelection, executable: string) {
  const locked = await lockFile(file, executable)
  let snapshot!: { mode: FilesystemMode; hostLoopback: boolean; readOnlyFolders: string[] }
  await withCleanup(locked, async () => {
    const document = repository(await locked.read(), workspace, file)
    const saved = document.repository
    const mode = selection.filesystemMode !== undefined ? selection.filesystemMode
      : saved.filesystem_mode === undefined ? "workspace_rw_deny" : saved.filesystem_mode
    if (typeof mode !== "string" || !(filesystemModes as readonly string[]).includes(mode))
      throw error("set_filesystem_mode", "Unknown filesystem mode")
    const hostLoopback = selection.hostLoopback !== undefined ? selection.hostLoopback
      : saved.host_loopback === undefined ? false : saved.host_loopback
    if (typeof hostLoopback !== "boolean") throw error("set_host_loopback", "Invalid localhost permission")
    const folders = selection.readOnlyFolders !== undefined
      ? selection.readOnlyFolders : saved.read_only_folders === undefined ? [] : saved.read_only_folders
    if (!Array.isArray(folders)) throw error("read_only_folders", "Invalid saved read-only directory list", [{ file }])
    const readOnlyFolders = await validateReadOnlyFolders(folders)
    snapshot = { mode: mode as FilesystemMode, hostLoopback, readOnlyFolders }
    document.repository = { ...saved, access: selection.access.id,
      filesystem_access: selection.access.filesystem_access, network_access: selection.access.network_access,
      filesystem_mode: mode, host_loopback: hostLoopback,
      ...(selection.readOnlyFolders === undefined ? {} : { read_only_folders: readOnlyFolders }) }
    await locked.write(`${JSON.stringify(document, null, 2)}\n`)
    await locked.commit()
  })
  return snapshot
}

/** Independent host-loopback permission. Legacy conversations start denied. */
async function readHostLoopback(file: string, workspace: string, executable: string): Promise<boolean> {
  const saved: unknown = repository(await readLockedFile(file, executable), workspace, file).repository.host_loopback
  if (saved === undefined) return false
  if (typeof saved === "boolean") return saved
  throw error("read_host_loopback", "Invalid saved localhost permission", [{ file }])
}

async function saveHostLoopback(file: string, workspace: string, enabled: boolean,
  executable: string): Promise<void> {
  if (typeof enabled !== "boolean") throw error("set_host_loopback", "Invalid localhost permission")
  const locked = await lockFile(file, executable)
  await withCleanup(locked, async () => {
    const document = repository(await locked.read(), workspace, file)
    document.repository = { ...document.repository, host_loopback: enabled }
    await locked.write(`${JSON.stringify(document, null, 2)}\n`)
    await locked.commit()
  })
}
async function validateReadOnlyFolders(paths: readonly string[]): Promise<string[]> {
  if (!Array.isArray(paths) || paths.length > 256 || paths.some(path => typeof path !== "string"
    || !path.trim() || !isAbsolute(path) || path.includes("\0")))
    throw error("read_only_folders", "Expected up to 256 absolute directory paths")
  const result: string[] = []
  const seen = new Set<string>()
  for (const selected of paths) {
    const path = await realpath(selected)
    if (!(await stat(path)).isDirectory())
      throw error("read_only_folders", "Read-only permission accepts directories only", [{ path: selected }])
    const key = process.platform === "win32" ? path.toLowerCase() : path
    if (seen.has(key)) throw error("read_only_folders", "Duplicate read-only directory", [{ path: selected }])
    seen.add(key)
    result.push(path)
  }
  return result
}
async function readReadOnlyFolders(file: string, workspace: string, executable: string): Promise<string[]> {
  const value: unknown = repository(await readLockedFile(file, executable), workspace, file).repository.read_only_folders
  if (value === undefined) return []
  if (!Array.isArray(value)) throw error("read_only_folders", "Invalid saved read-only directory list", [{ file }])
  return validateReadOnlyFolders(value)
}
/** Inspect through the existing native lease FIFO while a writer/Session owns
 * repo.json. Never parse a raw filesystem read racing its write or rollback. */
async function inspectReadOnlyFolders(file: string, workspace: string, executable: string):
  Promise<{ paths: string[]; changed: boolean }> {
  const document = repository(await readLockedFile(file, executable), workspace, file)
  return filterReadOnlyFolders(document.repository.read_only_folders ?? [], file)
}

async function filterReadOnlyFolders(stored: unknown, file: string):
  Promise<{ paths: string[]; changed: boolean }> {
  if (!Array.isArray(stored) || stored.length > 256 || stored.some(path =>
    typeof path !== "string" || !path.trim() || !isAbsolute(path) || path.includes("\0")))
    throw error("read_only_folders", "Invalid saved read-only directory list", [{ file }])
  const paths: string[] = []
  let changed = false
  for (const path of stored as string[]) {
    try {
      const canonical = await realpath(path)
      if ((await stat(canonical)).isDirectory()) paths.push(path)
      else changed = true
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code
      if (code === "ENOENT" || code === "ENOTDIR") changed = true
      else throw cause
    }
  }
  return { paths, changed }
}

/** Recheck under the native write lock before committing any removals. */
async function pruneReadOnlyFolders(file: string, workspace: string, executable: string):
  Promise<{ paths: string[]; changed: boolean }> {
  const locked = await lockFile(file, executable)
  let result: { paths: string[]; changed: boolean } = { paths: [], changed: false }
  await withCleanup(locked, async () => {
    const document = repository(await locked.read(), workspace, file)
    result = await filterReadOnlyFolders(document.repository.read_only_folders ?? [], file)
    if (result.changed) {
      document.repository = { ...document.repository, read_only_folders: result.paths }
      await locked.write(`${JSON.stringify(document, null, 2)}\n`)
      await locked.commit()
    }
  })
  return result
}
async function saveReadOnlyFolders(file: string, workspace: string, paths: readonly string[],
  executable: string): Promise<string[]> {
  const directories = await validateReadOnlyFolders(paths)
  const locked = await lockFile(file, executable)
  await withCleanup(locked, async () => {
    const document = repository(await locked.read(), workspace, file)
    document.repository = { ...document.repository, read_only_folders: directories }
    await locked.write(`${JSON.stringify(document, null, 2)}\n`)
    await locked.commit()
  })
  return directories
}
function repository(text: string, workspace: string, file: string) {
  let value: unknown
  try { value = JSON.parse(text) }
  catch (cause) {
    throw { ...error("read_repository", "Invalid repository metadata JSON", [{ path: file, payload: text }]),
      causes: [normalize_error(cause, { source: "desktop", operation: "JSON.parse" })] }
  }
  if (!object(value) || !object(value.repository) || typeof value.repository.path !== "string"
    || !isAbsolute(value.repository.path)
    || resolve(value.repository.path).toLowerCase() !== resolve(workspace).toLowerCase())
    throw error("access", "Repository identity does not match this conversation")
  return { ...value, repository: value.repository }
}
async function withCleanup(file: LockedFile, work: () => Promise<void>) {
  let failed: unknown
  try { await work() } catch (cause) { failed = cause }
  try { await file.close() }
  catch (cause) { throw { ...error("access", "Failed to release native file lock"), causes: [
    ...(failed === undefined ? [] : [normalize_error(failed, { source: "desktop", operation: "access" })]),
    normalize_error(cause, { source: "desktop", operation: "release_access" }),
  ] } }
  if (failed !== undefined) throw failed
}
async function acquireAccess(file: string, workspace: string, choice: Access, executable: string,
  expectedHostLoopback = false) {
  const locked = await lockFile(file, executable)
  try {
    const document = repository(await locked.read(), workspace, file)
    const repo = document.repository
    if (repo.access !== choice.id || repo.network_access !== choice.network_access
      || repo.filesystem_access !== choice.filesystem_access
      || (repo.host_loopback === undefined ? false : repo.host_loopback) !== expectedHostLoopback)
      throw error("acquire_access", "Permission changed before the native lock was acquired")
    document.repository = { ...repo, access: "pending" }
    await locked.write(`${JSON.stringify(document, null, 2)}\n`)
    return { network_access: choice.network_access, host_loopback: expectedHostLoopback,
      close: () => locked.close() }
  } catch (cause) { await withCleanup(locked, () => Promise.reject(cause)); throw cause }
}

// Native lock and permission lease are part of the same repository owner.
function transportError(operation: string, type: string, message: string, data: unknown[] = [], causes: HHError[] = []): HHError {
  return { source: "desktop_file_lock", operation, type, message, data, causes }
}
const openNativeFile = (path: string, executable: string): Promise<LockedFile> =>
  createNativeFileLockClient({ executable, args: ["--", "file_lock"], source: "desktop_file_lock" }).open(path)

type LocalLease = { ready: Promise<LockedFile>; closing: Promise<void> | null; reader: boolean; released: Promise<void> }
const localLeases = new Map<string, Set<LocalLease>>()
const fileKey = (path: string) => process.platform === "win32"
  ? resolve(path).toLowerCase() : resolve(path)

/** Register the native resource while it opens, not only after the first write.
 * Readers use that SAME handle's FIFO, including while a Session owns its lease.
 * Independent lock acquisitions still reach native and preserve contention errors. */
function lockFile(path: string, executable: string): Promise<LockedFile> {
  return openOwnedFile(path, executable, false)
}
function openOwnedFile(path: string, executable: string, reader: boolean): Promise<LockedFile> {
  const key = fileKey(path)
  const leases = localLeases.get(key) ?? new Set<LocalLease>()
  const reads = [...leases].filter(lease => lease.reader)
  // A short read scope must not create spurious native contention for a writer.
  // Wait BEFORE opening; never retry a failed native acquisition.
  if (!reader && reads.length)
    return Promise.all(reads.map(lease => lease.released)).then(() => openOwnedFile(path, executable, false))
  let accept!: (file: LockedFile) => void
  let reject!: (cause: unknown) => void
  const ready = new Promise<LockedFile>((resolve, fail) => { accept = resolve; reject = fail })
  let released!: () => void
  const lease: LocalLease = { ready, closing: null, reader,
    released: new Promise<void>(done => { released = done }) }
  leases.add(lease)
  localLeases.set(key, leases)
  const forget = () => {
    leases.delete(lease)
    released()
    if (!leases.size && localLeases.get(key) === leases) localLeases.delete(key)
  }
  void ready.catch(() => {}) // The original caller and any readers receive the same error.
  return (async () => {
    try {
      const native = await openNativeFile(path, executable)
      const owned: LockedFile = { ...native, close() {
        if (!lease.closing) lease.closing = native.close().finally(forget)
        return lease.closing
      } }
      accept(owned)
      return owned
    } catch (cause) { forget(); reject(cause); throw cause }
  })()
}

/** Explicit synchronized read, not an unlocked fs.readFile or a JSON retry.
 * If the resource is closing, wait for its close proof before acquiring a new
 * read scope. With no local owner, native locking excludes external writers. */
async function readLockedFile(path: string, executable: string): Promise<string> {
  const lease = localLeases.get(fileKey(path))?.values().next().value
  if (lease) {
    const owned = await lease.ready
    if (lease.closing) {
      await lease.closing
      return readLockedFile(path, executable)
    }
    return owned.read()
  }
  const owned = await openOwnedFile(path, executable, true)
  let text: string | undefined
  let failure: unknown
  try { text = await owned.read() } catch (cause) { failure = cause }
  try { await owned.close() }
  catch (cause) {
    if (failure === undefined) throw cause
    throw transportError("read_snapshot", "dependency_error", "Reading and releasing the file both failed",
      [{ path }], [normalize_error(failure, { source: "desktop_file_lock", operation: "read" }),
        normalize_error(cause, { source: "desktop_file_lock", operation: "close" })])
  }
  if (failure !== undefined) throw failure
  return text!
}

return { ownerDatabaseFile, readCatalog, createConversation, renameConversation, removeConversation,
  saveAccess, readAccess, readFilesystemMode, saveFilesystemMode, saveSendPermissions,
  readHostLoopback, saveHostLoopback, validateReadOnlyFolders, readReadOnlyFolders,
  inspectReadOnlyFolders, pruneReadOnlyFolders, saveReadOnlyFolders, acquireAccess,
  lockFile, readLockedFile, isFileLockContention }
}
