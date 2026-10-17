import { mkdir, readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { addRepo } from "../../lib/manager_conversation/src/manager_conversation.public.js"
import { listConversations } from "../../lib/conversation_list/dist/conversation_list.public.js"
import { error, object, type Conversation } from "../protocol.js"

export type ConversationOwner = Conversation & { directory: string; repositoryFile: string }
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
    owners.push({ id, directory, repositoryFile, repositoryPath: resolve(document.repository.path),
      title: group.first_user_messages[id]?.trim().slice(0, 100) || "Cuộc trò chuyện mới" })
  }
  return owners
}
export async function createConversation(databaseRoot: string, workspace: string, id = "new"): Promise<ConversationOwner> {
  const managed = await addRepo(resolve(workspace), id, databaseRoot)
  return { id: managed.conversation_id, directory: managed.conversation_db_path,
    repositoryFile: managed.repo_json_path, repositoryPath: resolve(workspace), title: "Cuộc trò chuyện mới" }
}
