/** Chat-local navigation preferences. Root's flat catalog never owns the
 * selected conversation or repository disclosure state in split mode. */
import { readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { isTextAppearance } from "@hh/desktop-protocol"

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/
const validPaths = paths => Array.isArray(paths) && paths.length <= 10000
  && paths.every(path => typeof path === "string" && path.length > 0
    && path.length <= 4096 && !path.includes("\0"))
const defaults = { locale: "vi", showTodoList: true, showThinking: true,
  userBubbleColor: "#212225", maxRequestRetries: 0 }
const color = value => typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value)
const preferences = value => {
  if (value === undefined) return { ...defaults }
  if (!value || (value.locale !== "vi" && value.locale !== "en")
    || typeof value.showTodoList !== "boolean" || !color(value.userBubbleColor)
    || value.showThinking !== undefined && typeof value.showThinking !== "boolean"
    || value.webKeywordColor !== undefined && value.webKeywordColor !== "" && !color(value.webKeywordColor)
    || value.maxRequestRetries !== undefined && (!Number.isInteger(value.maxRequestRetries)
      || value.maxRequestRetries < 0 || value.maxRequestRetries > 5)
    || value.textAppearance !== undefined && !isTextAppearance(value.textAppearance))
    throw Error("Invalid Chat-local appearance preferences")
  return {
    locale: value.locale, showTodoList: value.showTodoList,
    showThinking: value.showThinking ?? true, maxRequestRetries: value.maxRequestRetries ?? 0,
    userBubbleColor: value.userBubbleColor.toUpperCase(),
    ...(value.webKeywordColor !== undefined ? { webKeywordColor: value.webKeywordColor.toUpperCase() } : {}),
    ...(value.textAppearance === undefined ? {} : { textAppearance: structuredClone(value.textAppearance) }),
  }
}
const normalize = data => {
  if (!data || typeof data !== "object" || Array.isArray(data)
    || !validPaths(data.collapsedRepositories)
    || data.recentConversationId !== undefined
      && (typeof data.recentConversationId !== "string" || !ID.test(data.recentConversationId)))
    throw Error("Invalid Chat-local navigation state")
  return {
    collapsedRepositories: [...new Set(data.collapsedRepositories)],
    ...(data.preferences === undefined ? {} : { preferences: preferences(data.preferences) }),
    ...(data.recentConversationId === undefined ? {} : { recentConversationId: data.recentConversationId }),
  }
}

/** Chat alone resolves its startup selection from its own durable preference
 * and locally owned repository index. Root's order is never a preference. */
export function selectChatInitialConversation(links, requested, repositoryPath, recentId) {
  if (requested === "new") return undefined
  if (requested !== "auto")
    return links.find(link => link.conversationId === requested)?.conversationId
  return links.find(link => link.conversationId === recentId)?.conversationId
    ?? links.find(link => repositoryPath && link.repositoryPath === repositoryPath)?.conversationId
    ?? links[0]?.conversationId
}

export async function openChatNavigationState(workspaceRoot) {
  const path = join(workspaceRoot, "chat-navigation.json")
  let state
  try { state = normalize(JSON.parse(await readFile(path, "utf8"))) }
  catch (cause) {
    if (cause?.code !== "ENOENT") throw cause
    state = { collapsedRepositories: [] }
  }
  let writes = Promise.resolve()
  const save = () => {
    const snapshot = JSON.stringify(state)
    const task = writes.then(async () => {
      const temporary = path + "." + process.pid + ".tmp"
      await writeFile(temporary, snapshot, "utf8")
      await rename(temporary, path)
    })
    writes = task.catch(() => undefined)
    return task
  }
  return {
    snapshot: () => ({ collapsedRepositories: [...state.collapsedRepositories],
      ...(state.recentConversationId === undefined ? {} : { recentConversationId: state.recentConversationId }) }),
    preferences: () => preferences(state.preferences),
    async setPreferences(value) {
      state = { ...state, preferences: preferences(value) }
      await save()
      return preferences(state.preferences)
    },
    async setCollapsed(paths) {
      if (!validPaths(paths)) throw Error("Invalid collapsed repositories")
      state = { ...state, collapsedRepositories: [...new Set(paths)] }
      await save()
    },
    async setRecent(id) {
      if (id !== null && (typeof id !== "string" || !ID.test(id)))
        throw Error("Invalid recent conversation identity")
      if (id === null) {
        const { recentConversationId: _discard, ...rest } = state
        state = rest
      } else state = { ...state, recentConversationId: id }
      await save()
    },
    async drain() { await writes },
  }
}
