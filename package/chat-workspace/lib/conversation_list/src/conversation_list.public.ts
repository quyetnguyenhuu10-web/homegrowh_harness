import { readdir } from "node:fs/promises"
import { join } from "node:path"

import { firstUserMessage } from "./first_user_message.js"
import type { RepoConversations } from "./conversation_list.contract.js";


export type { RepoConversations } from "./conversation_list.contract.js";

/**
 * List conversations beneath the storage.conversation_db_directory root in
 * configs/conversation.toml: <root>/<repo>/<conversation_id>/repo.json.
 *
 * repo.json is written when a conversation is created; conversation.db may
 * not exist yet. Only direct, non-symlink directories are enumerated. The
 * first user message comes from the earliest user_message event in the DB.
 */
export async function listConversations(rootPath: string, normalize_error:
  (cause: unknown, context: { source: string; operation: string; data?: unknown[] }) => unknown
): Promise<RepoConversations[]> {
  if (typeof rootPath !== "string" || rootPath.trim().length === 0) {
    throw {
      source: "desktop_conversation_list", operation: "list_conversations",
      type: "validation_error", message: "Database root path must be a non-empty string",
      data: [{ path: rootPath }], causes: [],
    }
  }

  try {
    const repos = await readdir(rootPath, { withFileTypes: true })
    const result: RepoConversations[] = []
    for (const repo of repos.filter(entry => entry.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))) {
      const entries = await readdir(join(rootPath, repo.name), { withFileTypes: true })
      const conversationIds: string[] = []
      const firstUserMessages: Record<string, string | null> = Object.create(null)
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        const files = await readdir(join(rootPath, repo.name, entry.name), { withFileTypes: true })
        if (files.some(file => file.name === "repo.json" && file.isFile())) {
          conversationIds.push(entry.name)
          firstUserMessages[entry.name] = await firstUserMessage(join(rootPath, repo.name, entry.name))
        }
      }
      if (conversationIds.length > 0)
        result.push({
          repo: repo.name, conversation_ids: conversationIds.sort((a, b) => a.localeCompare(b)),
          first_user_messages: firstUserMessages,
        })
    }
    return result
  } catch (cause) {
    throw normalize_error(cause, {
      source: "desktop_conversation_list", operation: "list_conversations",
      data: [{ path: rootPath }],
    })
  }
}
