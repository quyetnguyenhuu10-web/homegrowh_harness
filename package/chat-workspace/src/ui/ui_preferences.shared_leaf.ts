import type { Bootstrap } from "@hh/desktop-protocol/types"
import { DEFAULT_TEXT_APPEARANCE, setTextAppearance, setWebKeywordColor,
  setUserBubbleColor, setTodoListVisible, setThinkingVisible } from "@hh/chat-ui-react/appearance"
import { setLocale } from "@hh/chat-ui-react/locale"

/** A WebContentsView has a separate JS/React store from the Personalization
 * window. Apply the *same* persisted snapshot on bootstrap and live SSE so
 * fonts, colors and visibility all reach every isolated chat surface. */
export function applyUiPreferencesSnapshot(
  preferences: Bootstrap["uiPreferences"],
  setMaxRequestRetries: (value: number) => void,
): void {
  setTextAppearance(preferences?.textAppearance ?? DEFAULT_TEXT_APPEARANCE)
  setWebKeywordColor(preferences?.webKeywordColor ?? "")
  if (!preferences) return
  setMaxRequestRetries(preferences.maxRequestRetries ?? 0)
  setLocale(preferences.locale)
  setTodoListVisible(preferences.showTodoList)
  setThinkingVisible(preferences.showThinking !== false)
  setUserBubbleColor(preferences.userBubbleColor)
}
