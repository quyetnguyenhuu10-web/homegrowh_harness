import { DEFAULT_TEXT_APPEARANCE, setTextAppearance, setWebKeywordColor,
  setUserBubbleColor, setTodoListVisible, setThinkingVisible } from "./appearance.shared_leaf.js"
import { setLocale } from "../../i18n/locale.shared_leaf.js"

import type { TextAppearance } from "./text_appearance.contract.js"
import type { AppLocale } from "../../i18n/locale.contract.js"

export type UiPreferencesSnapshot = Readonly<{ locale: AppLocale; showTodoList: boolean;
  showThinking?: boolean; userBubbleColor: string; webKeywordColor?: string;
  textAppearance?: TextAppearance; maxRequestRetries?: number }>

/** Apply the caller's persisted snapshot to this surface's appearance store. */
export function applyUiPreferencesSnapshot(
  preferences: UiPreferencesSnapshot | undefined,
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
