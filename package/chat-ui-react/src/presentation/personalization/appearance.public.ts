/** Published entrypoint. The renderer owns exactly one appearance store instance. */
export {
  DEFAULT_USER_BUBBLE_COLOR, isUserBubbleColor, getUserBubbleColor, setUserBubbleColor,
  useUserBubbleColor, DEFAULT_WEB_KEYWORD_COLOR, getWebKeywordColor, setWebKeywordColor, useWebKeywordColor,
  getTodoListVisible, setTodoListVisible, subscribeTodoListVisible,
  useTodoListVisible,
  getThinkingVisible, setThinkingVisible, subscribeThinkingVisible, useThinkingVisible,
} from "./appearance.shared_leaf.js"

export { DEFAULT_TEXT_APPEARANCE, getTextAppearance, setTextAppearance, useTextAppearance,
  subscribeTextAppearance, isTextAppearance } from "./appearance.shared_leaf.js"
export type { TextAppearance, TextAppearanceTarget, TextAppearanceStyle } from "./text_appearance.contract.js"
