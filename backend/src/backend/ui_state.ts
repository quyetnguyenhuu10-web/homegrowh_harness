import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { CustomFont } from "./custom_fonts.contract.js"
import type { UiPreferences } from "./ui_state.contract.js";

type TextAppearance = NonNullable<UiPreferences["textAppearance"]>
type TextAppearanceValidator = (value: unknown) => value is TextAppearance


export type { UiPreferences };
/** Custom font metadata validation belongs to this persistence operation:
 * only the UI-state JSON reader/writer uses it. */
function isCustomFont(value: unknown): value is CustomFont {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const font = value as Record<string, unknown>
  return typeof font.id === "string" && /^[0-9a-f]{64}$/.test(font.id)
    && font.family === `HHFont_${font.id}` && typeof font.name === "string"
    && font.name.length > 0 && font.name.length <= 255 && !/[\u0000-\u001f\u007f-\u009f/\\]/.test(font.name)
    && typeof font.format === "string" && ["ttf", "otf", "woff", "woff2"].includes(font.format)
    && Number.isInteger(font.size) && Number(font.size) > 0 && Number(font.size) <= 8 * 1024 * 1024
}
type UiState = { collapsedRepositories: string[]; recentConversationId?: string; preferences: UiPreferences;
  customFonts?: unknown }
const readFonts = (value: unknown): CustomFont[] => {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 20 || !value.every(isCustomFont)
    || new Set(value.map(font => font.id)).size !== value.length)
    throw new TypeError("Invalid saved Chat Workspace custom fonts")
  return value.map(font => ({ ...font }))
}
const defaultBubbleColor = "#212225"
// Construct detached full records for reads and queued writes; never retain caller objects.
const normalizeTextAppearance = (value: TextAppearance): TextAppearance => ({
  ai: { fontFamily: value.ai.fontFamily.trim(), color: value.ai.color.toUpperCase() },
  user: { fontFamily: value.user.fontFamily.trim(), color: value.user.color.toUpperCase() },
  tool: { fontFamily: value.tool.fontFamily.trim(), color: value.tool.color.toUpperCase() },
  repository: { fontFamily: value.repository.fontFamily.trim(), color: value.repository.color.toUpperCase() },
  conversation: { fontFamily: value.conversation.fontFamily.trim(), color: value.conversation.color.toUpperCase() },
})
const validColor = (value: unknown): value is string => typeof value === "string"
  && /^#[0-9a-fA-F]{6}$/.test(value)
const empty = (): UiState => ({ collapsedRepositories: [],
  preferences: { locale: "vi", showTodoList: true, showThinking: true, userBubbleColor: defaultBubbleColor,
    maxRequestRetries: 0 } })
const normalize = (value: unknown, isTextAppearance: TextAppearanceValidator): UiState => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return empty()
  const raw = value as Record<string, unknown>
  const collapsedRepositories = Array.isArray(raw.collapsedRepositories)
    ? raw.collapsedRepositories.filter((path): path is string => typeof path === "string" && path.length > 0) : []
  const recentConversationId = typeof raw.recentConversationId === "string"
    && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(raw.recentConversationId)
    ? raw.recentConversationId : undefined
  const settings = raw.preferences && typeof raw.preferences === "object" && !Array.isArray(raw.preferences)
    ? raw.preferences as Record<string, unknown> : {}
  return { collapsedRepositories,
    // Preserve malformed metadata for explicit font API errors, not silent loss
    // or a fatal renderer bootstrap. Unrelated preferences never repair it.
    ...(raw.customFonts !== undefined ? { customFonts: raw.customFonts } : {}),
    preferences: { locale: settings.locale === "en" ? "en" : "vi",
      maxRequestRetries: Number.isInteger(settings.maxRequestRetries) && Number(settings.maxRequestRetries) >= 0
        && Number(settings.maxRequestRetries) <= 5 ? Number(settings.maxRequestRetries) : 0,
      showTodoList: typeof settings.showTodoList === "boolean" ? settings.showTodoList : true,
      showThinking: typeof settings.showThinking === "boolean" ? settings.showThinking : true,
      ...(isTextAppearance(settings.textAppearance)
        ? { textAppearance: normalizeTextAppearance(settings.textAppearance) } : {}),
      userBubbleColor: validColor(settings.userBubbleColor)
        ? settings.userBubbleColor.toUpperCase() : defaultBubbleColor,
      ...(settings.webKeywordColor === "" || validColor(settings.webKeywordColor)
        ? { webKeywordColor: settings.webKeywordColor.toUpperCase() } : {}) },
    ...(recentConversationId ? { recentConversationId } : {}) }
}
export async function createUiState(databaseRoot: string, isTextAppearance: TextAppearanceValidator) {
  const directory = join(databaseRoot, "tmp")
  const path = join(directory, "chat-workspace-ui.json")
  await mkdir(directory, { recursive: true })
  let state: UiState
  try { state = normalize(JSON.parse(await readFile(path, "utf8")), isTextAppearance) }
  catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause
    state = empty()
  }
  let writes = Promise.resolve()
  const save = () => {
    const snapshot = JSON.stringify(state)
    const pending = writes.then(async () => {
      const temporary = `${path}.${process.pid}.tmp`
      await writeFile(temporary, snapshot, "utf8")
      await rename(temporary, path)
      return undefined
    })
    writes = pending.catch(() => undefined)
    return pending
  }
  return {
    fonts: (): CustomFont[] => readFonts(state.customFonts),
    setFonts(fonts: CustomFont[]) {
      if (!Array.isArray(fonts) || fonts.length > 20 || !fonts.every(isCustomFont)
        || new Set(fonts.map(font => font.id)).size !== fonts.length)
        throw new TypeError("Invalid Chat Workspace custom fonts")
      const removedFamilies = new Set(readFonts(state.customFonts)
        .filter(font => !fonts.some(next => next.id === font.id)).map(font => font.family))
      const appearance = state.preferences.textAppearance
      if (appearance && removedFamilies.size) {
        const next = normalizeTextAppearance(appearance)
        for (const entry of Object.values(next))
          if (removedFamilies.has(entry.fontFamily)) entry.fontFamily = ""
        state.preferences = { ...state.preferences, textAppearance: next }
      }
      state.customFonts = fonts.map(font => ({ ...font }))
      return save()
    },
    collapsed: () => [...state.collapsedRepositories],
    conversation: () => state.recentConversationId,
    preferences: (): UiPreferences => ({ ...state.preferences,
      ...(state.preferences.textAppearance
        ? { textAppearance: normalizeTextAppearance(state.preferences.textAppearance) } : {}) }),
    setPreferences(next: UiPreferences) {
      if ((next.locale !== "vi" && next.locale !== "en") || typeof next.showTodoList !== "boolean"
        || next.showThinking !== undefined && typeof next.showThinking !== "boolean"
        || next.textAppearance !== undefined && !isTextAppearance(next.textAppearance)
        || !validColor(next.userBubbleColor)
        || next.webKeywordColor !== undefined && next.webKeywordColor !== ""
          && !validColor(next.webKeywordColor)
        || next.maxRequestRetries !== undefined && (!Number.isInteger(next.maxRequestRetries)
          || next.maxRequestRetries < 0 || next.maxRequestRetries > 5))
        throw new TypeError("Invalid Chat Workspace appearance preferences")
      const textAppearance = next.textAppearance ?? state.preferences.textAppearance
      // Saved stopBehavior from older versions is deliberately discarded.
      // Stop and Pause are now independent controls, not a preference.
      state.preferences = { locale: next.locale, showTodoList: next.showTodoList,
        ...(textAppearance ? { textAppearance: normalizeTextAppearance(textAppearance) } : {}),
        showThinking: next.showThinking ?? state.preferences.showThinking ?? true,
        maxRequestRetries: next.maxRequestRetries ?? 0, userBubbleColor: next.userBubbleColor.toUpperCase(),
        ...(next.webKeywordColor !== undefined || state.preferences.webKeywordColor !== undefined
          ? { webKeywordColor: (next.webKeywordColor ?? state.preferences.webKeywordColor ?? "").toUpperCase() }
          : {}) }
      return save()
    },
    setCollapsed(paths: string[]) { state.collapsedRepositories = [...new Set(paths)]; return save() },
    setConversation(conversationId: string | null) {
      if (conversationId !== null && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/.test(conversationId))
        throw new TypeError("Invalid recent conversation ID")
      if (conversationId === null) delete state.recentConversationId
      else state.recentConversationId = conversationId
      return save()
    },
  }
}
