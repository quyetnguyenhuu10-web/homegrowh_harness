import { lstat, mkdir, readFile, rm } from "node:fs/promises"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import { normalize_error } from "@hh/error-contract"
import { addRepo } from "../../lib/manager_conversation/src/manager_conversation.public.js"
import { listConversations } from "../../lib/conversation_list/dist/conversation_list.public.js"
import { error, object, type Conversation } from "../protocol.public.js"
import { isFileLockContention, lockFile } from "./file_lock.js"

export type ConversationOwner = Conversation & { directory: string; repositoryFile: string; databaseFile: string }

export async function ownerDatabaseFile(directory: string, metadata: Record<string, unknown>): Promise<string> {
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
export async function readCatalog(databaseRoot: string): Promise<ConversationOwner[]> {
  await mkdir(databaseRoot, { recursive: true })
  const groups = await listConversations(databaseRoot)
  const owners: ConversationOwner[] = []
  for (const group of groups) for (const id of group.conversation_ids) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(id)) throw error("catalog", "Invalid stored conversation ID")
    const directory = join(databaseRoot, group.repo, id), repositoryFile = join(directory, "repo.json")
    const document: unknown = JSON.parse(await readFile(repositoryFile, "utf8"))
    if (!object(document) || document.conversation_id !== id || !object(document.repository)
      || typeof document.repository.path !== "string") throw error("catalog", "Invalid conversation metadata", [{ repositoryFile }])
    if (owners.some(owner => owner.id === id)) throw error("catalog", "Conversation ID is ambiguous across repositories", [{ id }])
    const storedTitle = "title" in document ? document.title : undefined
    if (storedTitle !== undefined && (typeof storedTitle !== "string" || !storedTitle.trim()
      || storedTitle.length > 100 || storedTitle.includes("\0")))
      throw error("catalog", "Invalid conversation title", [{ repositoryFile }])
    owners.push({ id, directory, repositoryFile, databaseFile: await ownerDatabaseFile(directory, document), repositoryPath: resolve(document.repository.path),
      title: (typeof storedTitle === "string" ? storedTitle.trim() : "")
        || group.first_user_messages[id]?.trim().slice(0, 100) || "Cuộc trò chuyện mới" })
  }
  return owners
}
export async function createConversation(databaseRoot: string, workspace: string, id = "new"): Promise<ConversationOwner> {
  const managed = await addRepo(resolve(workspace), id, databaseRoot)
  return { id: managed.conversation_id, directory: managed.conversation_db_path,
    repositoryFile: managed.repo_json_path, databaseFile: "conversation.db", repositoryPath: resolve(workspace), title: "Cuộc trò chuyện mới" }
}

export async function renameConversation(owner: ConversationOwner, title: string, executable: string): Promise<string> {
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
export async function removeConversation(databaseRoot: string, owner: ConversationOwner, executable: string): Promise<void> {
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
