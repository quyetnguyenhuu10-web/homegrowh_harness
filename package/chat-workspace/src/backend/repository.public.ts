/** Chat Workspace's durable repository metadata owner. The conversation event
 * database lives in the independent flat conversation backend; this store
 * owns only repository links and per-conversation workspace preferences. */
import { randomUUID } from "node:crypto"
import { lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { parse } from "smol-toml"
import { error, object, filesystemModes } from "@hh/desktop-protocol"
import type { Access, FilesystemMode } from "@hh/desktop-protocol/types"
import { normalize_error } from "@hh/error-contract"
import { createNativeFileLockClient, isFileLockContention } from "@hh/native-file-lock"
import { createWorkspacePermissionOwner, type SendPermissionSelection } from "./repository.permissions.js"

export type WorkspaceRepositoryLink = {
  conversationId: string
  repositoryPath: string
  repositoryFile: string
  modelDirectory: string
  chat_vendor?: { extension_id: string }
}
export type WorkspaceActiveModel = { model_id: string; reasoning_effort?: string }
export type WorkspaceRepositoryConfig = { workspaceRoot: string; configPath: string }
export type WorkspaceRepositoryStoreOptions = {
  workspaceRoot: string
  nativeExecutable: string
}

type LinkRow = {
  conversation_id: string
  repository_path: string
  repository_file: string
  model_directory: string
  chat_vendor_extension_id: string | null
}
const conversationIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/
const vendorIdPattern = /^[a-z][a-z0-9-]{0,79}$/
const tombstonePattern = /^\.unlinked-(.+)-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const samePath = (first: string, second: string) => {
  const left = resolve(first), right = resolve(second)
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right
}
function failure(operation: string, message: string, data: unknown[] = [], cause?: unknown): never {
  const initial = { source: "chat_workspace_repository", operation, type: "state_error",
    message, data, causes: [] }
  throw cause === undefined ? initial : {
    ...initial, causes: [normalize_error(cause, { source: "chat_workspace_repository", operation })],
  }
}
function validId(id: string): void {
  if (typeof id !== "string" || !conversationIdPattern.test(id))
    failure("repository_link", "Invalid conversation ID", [{ conversationId: id }])
}
function validVendor(id?: string): void {
  if (id !== undefined && (typeof id !== "string" || !vendorIdPattern.test(id)))
    failure("repository_link", "Invalid vendor extension ID", [{ extensionId: id }])
}
function storedModel(value: unknown, path: string): WorkspaceActiveModel {
  if (!isObject(value) || typeof value.model_id !== "string" || !value.model_id
    || (value.reasoning_effort !== undefined && typeof value.reasoning_effort !== "string"))
    failure("model_active", "Invalid persisted model selection", [{ path }])
  return { model_id: value.model_id as string,
    ...(typeof value.reasoning_effort === "string" ? { reasoning_effort: value.reasoning_effort } : {}) }
}

/** Config path is explicit and independent of the Session/runtime TOML. */
export async function readWorkspaceRepositoryConfig(configPath: string): Promise<WorkspaceRepositoryConfig> {
  const path = resolve(configPath)
  let document: unknown
  try { document = parse(await readFile(path, "utf8")) }
  catch (cause) { failure("workspace_config", "Cannot read Chat Workspace configuration", [{ path }], cause) }
  if (!isObject(document) || !isObject(document.storage)
    || typeof document.storage.workspace_db_directory !== "string"
    || !document.storage.workspace_db_directory.trim())
    failure("workspace_config", "Missing storage.workspace_db_directory", [{ path }])
  const directory = document.storage.workspace_db_directory as string
  return { workspaceRoot: resolve(dirname(path), directory), configPath: path }
}

/** Does not open or alter root conversation history. The authoritative index is
 * `<workspaceRoot>/workspace.sqlite`, as populated by the split migration. */
export async function openWorkspaceRepositoryStore(options: WorkspaceRepositoryStoreOptions) {
  if (!options || typeof options.workspaceRoot !== "string" || !options.workspaceRoot.trim()
    || !isAbsolute(options.workspaceRoot))
    failure("workspace_open", "Workspace metadata root must be an absolute directory")
  if (typeof options.nativeExecutable !== "string" || !options.nativeExecutable.trim()
    || !isAbsolute(options.nativeExecutable))
    failure("workspace_open", "A native file-lock executable is required")
  const workspaceRoot = resolve(options.workspaceRoot)
  await mkdir(workspaceRoot, { recursive: true })
  const rootInfo = await lstat(workspaceRoot)
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink())
    failure("workspace_open", "Workspace metadata root must be a real directory", [{ workspaceRoot }])
  const dbPath = join(workspaceRoot, "workspace.sqlite")
  const db = new DatabaseSync(dbPath, { timeout: 5_000 })
  try {
    // ATTACH-based deletion of catalog.sqlite + workspace.sqlite relies on
    // SQLite's rollback super-journal for one cross-database commit.
    const mode = db.prepare("PRAGMA journal_mode=DELETE").get() as { journal_mode?: string } | undefined
    if (mode?.journal_mode?.toLowerCase() !== "delete")
      failure("workspace_open", "Workspace SQLite must use DELETE journaling for cross-database atomicity", [{ dbPath, mode }])
    db.exec("PRAGMA busy_timeout=5000")
    db.exec(`CREATE TABLE IF NOT EXISTS repository_links (
      conversation_id TEXT PRIMARY KEY,
      repository_path TEXT NOT NULL,
      repository_file TEXT NOT NULL,
      model_directory TEXT NOT NULL,
      chat_vendor_extension_id TEXT
    ) STRICT`)
    const columns = db.prepare("PRAGMA table_info(repository_links)").all() as { name: string }[]
    const expected = ["conversation_id", "repository_path", "repository_file", "model_directory", "chat_vendor_extension_id"]
    if (!expected.every(name => columns.some(item => item.name === name)))
      failure("workspace_open", "Workspace repository index schema is incompatible", [{ dbPath }])
  } catch (cause) { db.close(); throw cause }

  const permissionOwner = createWorkspacePermissionOwner({
    error, object, filesystemModes, normalizeError: normalize_error,
    createNativeFileLockClient, isFileLockContention,
  }, true)
  const modelWrites = new Map<string, Promise<void>>()
  const stagedIds = new Set<string>()
  let closed = false
  const requireOpen = () => {
    if (closed) failure("workspace_store", "Workspace repository store is closed")
  }
  const record = (row: LinkRow): WorkspaceRepositoryLink => {
    validId(row.conversation_id)
    validVendor(row.chat_vendor_extension_id ?? undefined)
    const id = row.conversation_id
    const directory = join(workspaceRoot, id)
    if (!isAbsolute(row.repository_path) || !isAbsolute(row.repository_file)
      || !isAbsolute(row.model_directory)
      || !samePath(directory, row.model_directory)
      || !samePath(join(directory, "repo.json"), row.repository_file))
      failure("workspace_link", "Repository link escapes its workspace metadata owner", [{ conversationId: id }])
    return { conversationId: id, repositoryPath: resolve(row.repository_path),
      repositoryFile: resolve(row.repository_file), modelDirectory: resolve(row.model_directory),
      ...(row.chat_vendor_extension_id ? { chat_vendor: { extension_id: row.chat_vendor_extension_id } } : {}) }
  }
  const query = db.prepare(`SELECT conversation_id, repository_path, repository_file,
    model_directory, chat_vendor_extension_id FROM repository_links WHERE conversation_id=?`)
  const get = (conversationId: string): WorkspaceRepositoryLink | null => {
    requireOpen()
    validId(conversationId)
    const row = query.get(conversationId) as LinkRow | undefined
    return row ? record(row) : null
  }
  const requireLink = (id: string): WorkspaceRepositoryLink => {
    if (stagedIds.has(id)) failure("workspace_link", "Conversation metadata is staged for deletion", [{ conversationId: id }])
    const item = get(id)
    if (!item) failure("workspace_link", "Conversation has no repository link", [{ conversationId: id }])
    return item
  }
  const metadata = async (link: WorkspaceRepositoryLink) => {
    let document: unknown
    try { document = JSON.parse(await permissionOwner.readLockedFile(link.repositoryFile, options.nativeExecutable)) }
    catch (cause) { failure("repository_read", "Cannot read linked repository metadata", [{ path: link.repositoryFile }], cause) }
    if (!isObject(document) || document.conversation_id !== link.conversationId
      || !isObject(document.repository) || typeof document.repository.path !== "string"
      || !samePath(document.repository.path, link.repositoryPath))
      failure("repository_read", "Repository metadata disagrees with the SQLite link", [{ conversationId: link.conversationId }])
    if ((document.chat_vendor === undefined) !== (link.chat_vendor === undefined)
      || (link.chat_vendor && (!isObject(document.chat_vendor)
        || document.chat_vendor.extension_id !== link.chat_vendor.extension_id)))
      failure("repository_read", "Vendor metadata disagrees with the SQLite link", [{ conversationId: link.conversationId }])
    return document
  }
  const list = (): WorkspaceRepositoryLink[] => {
    requireOpen()
    return (db.prepare(`SELECT conversation_id, repository_path, repository_file,
      model_directory, chat_vendor_extension_id FROM repository_links ORDER BY rowid`).all() as LinkRow[]).map(record)
  }
  // A crash can interrupt after renaming the metadata folder, or after the
  // attached SQLite deletion commit. The committed index decides whether to
  // restore the old folder or complete the cleanup. Never drop a live link.
  for (const entry of await readdir(workspaceRoot, { withFileTypes: true })) {
    const match = tombstonePattern.exec(entry.name)
    if (!match || !conversationIdPattern.test(match[1]!)) continue
    const id = match[1]!, stagedPath = join(workspaceRoot, entry.name)
    if (!entry.isDirectory() || entry.isSymbolicLink())
      failure("workspace_recover", "Staged workspace metadata is not a real directory", [{ stagedPath }])
    const original = join(workspaceRoot, id)
    if (get(id)) {
      try { await lstat(original); failure("workspace_recover", "Live workspace metadata conflicts with a staged folder", [{ original, stagedPath }]) }
      catch (cause) { if (!isObject(cause) || cause.code !== "ENOENT") throw cause }
      await rename(stagedPath, original)
    } else await rm(stagedPath, { recursive: true })
  }
  const link = async (conversationId: string, repositoryPath: string, extensionId?: string) => {
    requireOpen()
    validId(conversationId); validVendor(extensionId)
    if (typeof repositoryPath !== "string" || !isAbsolute(repositoryPath))
      failure("repository_link", "Repository path must be absolute", [{ repositoryPath }])
    const workspace = resolve(repositoryPath)
    if (!(await stat(workspace)).isDirectory())
      failure("repository_link", "Repository path must be a directory", [{ repositoryPath: workspace }])
    const directory = join(workspaceRoot, conversationId)
    const repositoryFile = join(directory, "repo.json")
    const existing = get(conversationId)
    if (existing) failure("repository_link", "Conversation already has a repository link", [{ conversationId }])
    // mkdir is exclusive; a half-migrated/unindexed folder is never overwritten.
    await mkdir(directory)
    const document: Record<string, unknown> = {
      conversation_id: conversationId, database_file: "conversation.db",
      repository: { path: workspace, access: "none", filesystem_access: "read_write", network_access: "none" },
      ...(extensionId ? { chat_vendor: { extension_id: extensionId } } : {}),
    }
    try {
      await writeFile(repositoryFile, JSON.stringify(document, null, 2) + "\n", { encoding: "utf8", flag: "wx" })
      db.prepare(`INSERT INTO repository_links
        (conversation_id, repository_path, repository_file, model_directory, chat_vendor_extension_id)
        VALUES (?, ?, ?, ?, ?)`).run(conversationId, workspace, repositoryFile, directory, extensionId ?? null)
      return requireLink(conversationId)
    } catch (cause) {
      try { await rm(directory, { recursive: true }) }
      catch (cleanup) {
        throw { ...error("repository_link", "Link creation and rollback both failed", [{ conversationId }]),
          causes: [normalize_error(cause, { source: "chat_workspace_repository", operation: "repository_link" }),
            normalize_error(cleanup, { source: "chat_workspace_repository", operation: "rollback_link" })] }
      }
      throw cause
    }
  }

  /** Stage before the enclosing owner commits deletion across both SQLite
   * indices. The link remains in workspace.sqlite until that transaction.
   * Caller must rollback both staged directories on transaction failure. */
  const stageUnlink = async (conversationId: string) => {
    const owner = requireLink(conversationId)
    stagedIds.add(conversationId)
    let stagedPath: string | undefined
    try {
    await modelWrites.get(conversationId)
    const directory = owner.modelDirectory
    const info = await lstat(directory)
    if (!info.isDirectory() || info.isSymbolicLink())
      failure("repository_unlink", "Workspace metadata is not a real directory", [{ directory }])
    // The native lock proves no native Session owns repo.json. It is released
    // before renaming the folder, to respect Windows file sharing semantics.
    const locked = await permissionOwner.lockFile(owner.repositoryFile, options.nativeExecutable)
    try { await metadataWithLease(locked, owner) }
    finally { await locked.close() }
    stagedPath = join(workspaceRoot, `.unlinked-${conversationId}-${randomUUID()}`)
    await rename(directory, stagedPath)
    let settled = false
    return {
      stagedPath,
      async rollback(): Promise<void> {
        if (settled) return
        if (!get(conversationId)) failure("repository_rollback", "Cannot restore metadata after committed unlink", [{ conversationId }])
        await rename(stagedPath!, directory)
        settled = true
        stagedIds.delete(conversationId)
      },
      async finalize(): Promise<void> {
        if (settled) return
        if (get(conversationId)) failure("repository_finalize", "Repository link must be committed as deleted before finalizing", [{ conversationId }])
        await rm(stagedPath!, { recursive: true })
        settled = true
        stagedIds.delete(conversationId)
      },
    }
    } catch (cause) {
      // The rename is the only irreversible staging boundary. If constructing
      // the handle fails afterward, expose the tombstone for startup recovery.
      stagedIds.delete(conversationId)
      throw cause
    }
  }
  /** Standalone convenience; the host uses stageUnlink with its ATTACH commit. */
  const unlink = async (conversationId: string): Promise<void> => {
    const stage = await stageUnlink(conversationId)
    try {
      const deleted = db.prepare("DELETE FROM repository_links WHERE conversation_id=?").run(conversationId)
      if (deleted.changes !== 1) failure("repository_unlink", "Repository link changed during deletion", [{ conversationId }])
    } catch (cause) {
      try { await stage.rollback() }
      catch (cleanup) {
        throw { ...error("repository_unlink", "Unlink and rollback both failed", [{ conversationId }]),
          causes: [normalize_error(cause, { source: "chat_workspace_repository", operation: "repository_unlink" }),
            normalize_error(cleanup, { source: "chat_workspace_repository", operation: "rollback_unlink" })] }
      }
      throw cause
    }
    await stage.finalize()
  }
  const metadataWithLease = async (locked: { read(): Promise<string> }, owner: WorkspaceRepositoryLink) => {
    const document: unknown = JSON.parse(await locked.read())
    if (!isObject(document) || document.conversation_id !== owner.conversationId
      || !isObject(document.repository) || typeof document.repository.path !== "string"
      || !samePath(document.repository.path, owner.repositoryPath))
      failure("repository_read", "Repository metadata disagrees with the SQLite link", [{ conversationId: owner.conversationId }])
    if ((document.chat_vendor === undefined) !== (owner.chat_vendor === undefined)
      || (owner.chat_vendor && (!isObject(document.chat_vendor)
        || document.chat_vendor.extension_id !== owner.chat_vendor.extension_id)))
      failure("repository_read", "Vendor metadata disagrees with the SQLite link", [{ conversationId: owner.conversationId }])
    return document
  }
  const renameConversation = async (conversationId: string, title: string): Promise<string> => {
    const owner = requireLink(conversationId)
    if (typeof title !== "string" || !title.trim() || title.trim().length > 100 || title.includes("\0"))
      failure("rename_conversation", "Conversation title must contain 1 to 100 characters")
    const locked = await permissionOwner.lockFile(owner.repositoryFile, options.nativeExecutable)
    try {
      const document = await metadataWithLease(locked, owner)
      await locked.write(JSON.stringify({ ...document, title: title.trim() }, null, 2) + "\n")
      await locked.commit()
      return title.trim()
    } finally { await locked.close() }
  }
  const readActiveModel = async (conversationId: string): Promise<WorkspaceActiveModel | null> => {
    await modelWrites.get(conversationId)
    const path = join(requireLink(conversationId).modelDirectory, "model_active.json")
    let raw: string
    try { raw = await readFile(path, "utf8") }
    catch (cause) {
      if (isObject(cause) && cause.code === "ENOENT") return null
      throw cause
    }
    try { return storedModel(JSON.parse(raw), path) }
    catch (cause) {
      if (isObject(cause) && "source" in cause && "causes" in cause) throw cause
      failure("model_active", "Cannot parse saved model selection", [{ path }], cause)
    }
  }
  const writeActiveModel = async (conversationId: string, selection: WorkspaceActiveModel): Promise<void> => {
    const owner = requireLink(conversationId)
    const path = join(owner.modelDirectory, "model_active.json")
    const temporary = join(owner.modelDirectory, `.model_active.json.${randomUUID()}.tmp`)
    const validated = storedModel(selection, path)
    const write = async () => {
      try {
        await writeFile(temporary, JSON.stringify(validated, null, 2) + "\n", { encoding: "utf8", flag: "wx" })
        await rename(temporary, path)
      } catch (cause) {
        try { await rm(temporary, { force: true }) }
        catch (cleanup) {
          throw { ...error("model_active", "Model write and cleanup both failed", [{ path }]),
            causes: [normalize_error(cause, { source: "chat_workspace_repository", operation: "model_active" }),
              normalize_error(cleanup, { source: "chat_workspace_repository", operation: "model_cleanup" })] }
        }
        throw cause
      }
    }
    const previous = modelWrites.get(conversationId)
    const pending = (previous ?? Promise.resolve()).catch(() => undefined).then(write)
    modelWrites.set(conversationId, pending)
    try { await pending }
    finally { if (modelWrites.get(conversationId) === pending) modelWrites.delete(conversationId) }
  }
  // Every persisted permission is read or committed through the original
  // native file-lock transaction protocol. The link validates the path owner.
  const permission = (id: string) => {
    const owner = requireLink(id)
    return { file: owner.repositoryFile, workspace: owner.repositoryPath, executable: options.nativeExecutable }
  }
  const permit = permissionOwner
  /** Composer supplies only the selected field/value. All validation and
   * native repo.json writes are performed by the Chat Workspace Backend. */
  const setPermission = async (id: string, field: "access" | "filesystem_mode" | "host_loopback",
    value: string | boolean, choices: readonly Access[]): Promise<void> => {
    const p = permission(id)
    if (field === "access") {
      const choice = typeof value === "string" ? choices.find(candidate => candidate.id === value) : undefined
      if (!choice) failure("set_access", "Unknown access selection", [{ access: value }])
      await permit.saveAccess(p.file, p.workspace, choice, p.executable)
      return
    }
    if (field === "filesystem_mode") {
      if (typeof value !== "string" || !(filesystemModes as readonly string[]).includes(value))
        failure("set_filesystem_mode", "Unknown filesystem mode", [{ value }])
      await permit.saveFilesystemMode(p.file, p.workspace, value as FilesystemMode, p.executable)
      return
    }
    if (field === "host_loopback") {
      if (typeof value !== "boolean") failure("set_host_loopback", "Invalid localhost permission", [{ value }])
      await permit.saveHostLoopback(p.file, p.workspace, value, p.executable)
      return
    }
    failure("set_permission", "Unknown permission field", [{ field }])
  }
  return {
    workspaceRoot, dbPath, get, list, link, stageUnlink, unlink, metadata: (id: string) => metadata(requireLink(id)),
    rename: renameConversation, readActiveModel, writeActiveModel, setPermission,
    readAccess: (id: string, choices: readonly Access[]) => {
      const p = permission(id); return permit.readAccess(p.file, p.workspace, choices, p.executable)
    },
    saveAccess: (id: string, choice: Access) => {
      const p = permission(id); return permit.saveAccess(p.file, p.workspace, choice, p.executable)
    },
    readFilesystemMode: (id: string) => {
      const p = permission(id); return permit.readFilesystemMode(p.file, p.workspace, p.executable)
    },
    saveFilesystemMode: (id: string, mode: FilesystemMode) => {
      const p = permission(id); return permit.saveFilesystemMode(p.file, p.workspace, mode, p.executable)
    },
    readHostLoopback: (id: string) => {
      const p = permission(id); return permit.readHostLoopback(p.file, p.workspace, p.executable)
    },
    saveHostLoopback: (id: string, enabled: boolean) => {
      const p = permission(id); return permit.saveHostLoopback(p.file, p.workspace, enabled, p.executable)
    },
    readReadOnlyFolders: (id: string) => {
      const p = permission(id); return permit.readReadOnlyFolders(p.file, p.workspace, p.executable)
    },
    saveReadOnlyFolders: (id: string, folders: readonly string[]) => {
      const p = permission(id); return permit.saveReadOnlyFolders(p.file, p.workspace, folders, p.executable)
    },
    inspectReadOnlyFolders: (id: string) => {
      const p = permission(id); return permit.inspectReadOnlyFolders(p.file, p.workspace, p.executable)
    },
    pruneReadOnlyFolders: (id: string) => {
      const p = permission(id); return permit.pruneReadOnlyFolders(p.file, p.workspace, p.executable)
    },
    saveSendPermissions: (id: string, selection: SendPermissionSelection) => {
      const p = permission(id); return permit.saveSendPermissions(p.file, p.workspace, selection, p.executable)
    },
    acquireAccess: (id: string, choice: Access, expectedHostLoopback = false) => {
      const p = permission(id); return permit.acquireAccess(p.file, p.workspace, choice, p.executable, expectedHostLoopback)
    },
    close() { if (closed) return; closed = true; db.close() },
  }
}
export type WorkspaceRepositoryStore = Awaited<ReturnType<typeof openWorkspaceRepositoryStore>>
