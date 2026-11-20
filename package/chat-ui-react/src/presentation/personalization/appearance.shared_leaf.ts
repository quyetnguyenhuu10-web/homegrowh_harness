/**
 * @shared-leaf-reason: Personalization and ChatContainer are independently mounted
 * Public UI entrypoints that must observe one renderer-wide appearance and Todo preference
 * snapshot with the same React subscription callbacks and mutation behavior.
 * @shared-leaf-alternatives: Parent-prop injection would change published Personalization
 * and ChatContainer signatures and Host persistence paths; duplicating stores splits
 * renderer state and subscriber notification. Public modules only expose this one owner.
 */
import { useSyncExternalStore } from "react"

const listeners = new Set<() => void>()
let visible = true
let thinkingVisible = true
const thinkingListeners = new Set<() => void>()
export const DEFAULT_USER_BUBBLE_COLOR = "#212225"
let userBubbleColor = DEFAULT_USER_BUBBLE_COLOR
const colorListeners = new Set<() => void>()

export function isUserBubbleColor(value: unknown): value is string {
  return typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value)
}
/** Renderer-wide appearance snapshot. Persisted solely by Chat Workspace's backend tmp owner. */
export function getUserBubbleColor(): string { return userBubbleColor }
export function setUserBubbleColor(value: string): void {
  if (!isUserBubbleColor(value)) throw new TypeError("Invalid user bubble color")
  const next = value.toUpperCase()
  if (userBubbleColor === next) return
  userBubbleColor = next
  for (const listener of colorListeners) listener()
}
export function useUserBubbleColor(): string {
  return useSyncExternalStore(
    listener => { colorListeners.add(listener); return () => { colorListeners.delete(listener) } },
    getUserBubbleColor, getUserBubbleColor)
}

/** Empty means Web search keywords inherit the current Tool text color. */
export const DEFAULT_WEB_KEYWORD_COLOR = ""
let webKeywordColor = DEFAULT_WEB_KEYWORD_COLOR
const webKeywordListeners = new Set<() => void>()
export function getWebKeywordColor(): string { return webKeywordColor }
export function setWebKeywordColor(value: string): void {
  if (value !== "" && !isUserBubbleColor(value)) throw new TypeError("Invalid web keyword color")
  const next = value.toUpperCase()
  if (next === webKeywordColor) return
  webKeywordColor = next
  for (const listener of webKeywordListeners) listener()
}
export function useWebKeywordColor(): string {
  return useSyncExternalStore(
    listener => { webKeywordListeners.add(listener); return () => { webKeywordListeners.delete(listener) } },
    getWebKeywordColor, getWebKeywordColor)
}

/** Presentation preference only. Never filters Todo tool history or modifies agent data. */
export function getTodoListVisible(): boolean { return visible }
export function setTodoListVisible(next: boolean): void {
  if (next === visible) return
  visible = next
  for (const listener of listeners) listener()
}
export function subscribeTodoListVisible(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
export function useTodoListVisible(): boolean {
  return useSyncExternalStore(subscribeTodoListVisible, getTodoListVisible, getTodoListVisible)
}

/** Presentation only. Stored thinking rows and streamed model data stay intact. */
export function getThinkingVisible(): boolean { return thinkingVisible }
export function setThinkingVisible(next: boolean): void {
  if (typeof next !== "boolean") throw new TypeError("Invalid thinking visibility")
  if (next === thinkingVisible) return
  thinkingVisible = next
  for (const listener of thinkingListeners) listener()
}
export function subscribeThinkingVisible(listener: () => void): () => void {
  thinkingListeners.add(listener)
  return () => { thinkingListeners.delete(listener) }
}
export function useThinkingVisible(): boolean {
  return useSyncExternalStore(subscribeThinkingVisible, getThinkingVisible, getThinkingVisible)
}


export type { TextAppearance, TextAppearanceTarget, TextAppearanceStyle } from "./text_appearance.contract.js"
import type { TextAppearance } from "./text_appearance.contract.js"

export const TEXT_APPEARANCE_TARGETS = ["ai", "user", "tool", "repository", "conversation"] as const
const emptyTextStyle = Object.freeze({ fontFamily: "", color: "" })
/** No overrides by default: existing colors, hover states and font fallbacks remain intact. */
export const DEFAULT_TEXT_APPEARANCE: TextAppearance = Object.freeze({
  ai: emptyTextStyle, user: emptyTextStyle, tool: emptyTextStyle,
  repository: emptyTextStyle, conversation: emptyTextStyle,
})
let textAppearance = DEFAULT_TEXT_APPEARANCE
const textListeners = new Set<() => void>()

export function isTextFontFamily(value: unknown): value is string {
  return typeof value === "string" && value.length <= 160
    && !/[;{}<>\\()\x00-\x1f\x7f-\x9f]/u.test(value)
}
export function isTextAppearance(value: unknown): value is TextAppearance {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return TEXT_APPEARANCE_TARGETS.every(target => {
    const style = record[target]
    if (!style || typeof style !== "object" || Array.isArray(style)) return false
    const entry = style as Record<string, unknown>
    return isTextFontFamily(entry.fontFamily)
      && typeof entry.color === "string" && (entry.color === "" || isUserBubbleColor(entry.color))
  })
}
export function getTextAppearance(): TextAppearance { return textAppearance }
export function setTextAppearance(value: TextAppearance): void {
  if (!isTextAppearance(value)) throw new TypeError("Invalid text appearance preferences")
  const style = (entry: TextAppearance["ai"]) => Object.freeze({
    fontFamily: entry.fontFamily.trim(), color: entry.color.toUpperCase(),
  })
  const next: TextAppearance = Object.freeze({ ai: style(value.ai), user: style(value.user),
    tool: style(value.tool), repository: style(value.repository), conversation: style(value.conversation) })
  if (TEXT_APPEARANCE_TARGETS.every(target => next[target].fontFamily === textAppearance[target].fontFamily
    && next[target].color === textAppearance[target].color)) return
  textAppearance = next
  for (const listener of textListeners) listener()
}
export function subscribeTextAppearance(listener: () => void): () => void {
  textListeners.add(listener)
  return () => { textListeners.delete(listener) }
}
export function useTextAppearance(): TextAppearance {
  return useSyncExternalStore(subscribeTextAppearance, getTextAppearance, getTextAppearance)
}
