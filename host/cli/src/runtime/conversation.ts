import { resolve } from "node:path"

import { objectValue } from "./value.js"
import type { ChatMessage, ConversationAccess, ConversationValue, RuntimeEvent } from "./types.js"

function pathKey(value: string) {
  return resolve(value).replace(/[\\/]+$/, "").toLowerCase()
}

export function workspaceRepositories(workspace: string, conversation: ConversationValue) {
  const key = pathKey(workspace)
  return {
    internal: conversation.internal_repo.find((entry) => pathKey(entry.path) === key),
    external: conversation.external_repo.find((entry) => pathKey(entry.path) === key),
  }
}

export function conversationAccess(workspace: string, conversation: ConversationValue): ConversationAccess {
  const { internal, external } = workspaceRepositories(workspace, conversation)
  const repository = internal ?? external
  const selected = repository?.access ?? conversation.access_defauls
  return selected === "default" ? conversation.access_defauls : selected
}

export function historyMessages(history: unknown[]): ChatMessage[] {
  const result: ChatMessage[] = []
  for (const raw of history) {
    const message = objectValue(raw)
    if ((message?.role !== "user" && message?.role !== "assistant") || typeof message.content !== "string") continue
    result.push({ role: message.role, content: message.content })
  }
  return result
}

export function latestHistorySnapshot(events: RuntimeEvent[]) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!
    if (event.source !== "host_cli" || event.type !== "history_snapshot") continue
    const data = objectValue(event.data)
    return {
      history: Array.isArray(data?.history) ? data.history : undefined,
    }
  }
  return null
}

export function latestHistory(events: RuntimeEvent[]) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!
    if (event.source !== "host_cli" || event.type !== "history_snapshot") continue
    const data = objectValue(event.data)
    if (Array.isArray(data?.history)) return data.history
  }
  return undefined
}

export function trimHistoryToTurns(history: unknown[], maxTurns = 25) {
  if (maxTurns <= 0) return []
  let turns = 0
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const message = objectValue(history[index])
    if (message?.role === "user" || message?.role === "assistant" || message?.role === "tool") turns += 1
    if (turns >= maxTurns) return history.slice(index)
  }
  return history
}
