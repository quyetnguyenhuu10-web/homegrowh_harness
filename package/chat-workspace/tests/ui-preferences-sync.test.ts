import { expect, test } from "bun:test"
import { applyUiPreferencesSnapshot } from "../src/ui/ui_preferences.shared_leaf.js"
import { DEFAULT_TEXT_APPEARANCE, getTextAppearance, setTextAppearance, getUserBubbleColor,
  setUserBubbleColor, getWebKeywordColor, setWebKeywordColor, getTodoListVisible,
  setTodoListVisible, getThinkingVisible, setThinkingVisible,
  subscribeTextAppearance } from "@hh/chat-ui-react/appearance"
import { getLocale, setLocale } from "@hh/chat-ui-react/locale"
import type { Bootstrap } from "@hh/desktop-protocol/types"

const saved = (): NonNullable<Bootstrap["uiPreferences"]> => ({
  locale: "en", showTodoList: false, showThinking: false,
  userBubbleColor: "#1A2B3C", webKeywordColor: "#3D4E5F",
  maxRequestRetries: 4,
  textAppearance: {
    ai: { fontFamily: "Arial", color: "#102030" },
    user: { fontFamily: "Verdana", color: "#203040" },
    tool: { fontFamily: "Consolas", color: "#304050" },
    repository: { fontFamily: "monospace", color: "#405060" },
    conversation: { fontFamily: "", color: "#506070" },
  },
})

test("full persisted SSE preferences hydrate every renderer-local appearance owner", () => {
  const old = { text: getTextAppearance(), color: getUserBubbleColor(),
    web: getWebKeywordColor(), todo: getTodoListVisible(),
    thinking: getThinkingVisible(), locale: getLocale() }
  let notifications = 0
  const stop = subscribeTextAppearance(() => notifications++)
  const retries: number[] = []
  try {
    const preferences = saved()
    // A newly mounted WebContentsView starts with independent defaults.
    applyUiPreferencesSnapshot(undefined, () => {})
    applyUiPreferencesSnapshot(preferences, value => retries.push(value))
    expect(retries).toEqual([4])
    expect(getLocale()).toBe("en")
    expect(getTodoListVisible()).toBe(false)
    expect(getThinkingVisible()).toBe(false)
    expect(getUserBubbleColor()).toBe("#1A2B3C")
    expect(getWebKeywordColor()).toBe("#3D4E5F")
    expect(getTextAppearance()).toEqual(preferences.textAppearance)
    expect(notifications).toBeGreaterThan(0)

    // Another Personalization save is delivered to an already-mounted Chat
    // WebContentsView over SSE, without remounting it or re-running bootstrap.
    applyUiPreferencesSnapshot({ ...preferences,
      showTodoList: true, showThinking: true, userBubbleColor: "#AABBCC",
      webKeywordColor: "", maxRequestRetries: 1,
      textAppearance: { ...preferences.textAppearance!,
        tool: { fontFamily: "Courier New", color: "#ABCDEF" } },
    }, value => retries.push(value))
    expect(retries).toEqual([4, 1])
    expect(getTodoListVisible()).toBe(true)
    expect(getThinkingVisible()).toBe(true)
    expect(getUserBubbleColor()).toBe("#AABBCC")
    expect(getWebKeywordColor()).toBe("")
    expect(getTextAppearance().tool).toEqual({ fontFamily: "Courier New", color: "#ABCDEF" })

    // A legacy boot without saved text overrides restores the real defaults,
    // rather than leaving a previous conversation's font/color stuck.
    applyUiPreferencesSnapshot({ ...preferences, textAppearance: undefined,
      webKeywordColor: undefined }, value => retries.push(value))
    expect(getTextAppearance()).toEqual(DEFAULT_TEXT_APPEARANCE)
    expect(getWebKeywordColor()).toBe("")
  } finally {
    stop()
    setTextAppearance(old.text)
    setUserBubbleColor(old.color)
    setWebKeywordColor(old.web)
    setTodoListVisible(old.todo)
    setThinkingVisible(old.thinking)
    setLocale(old.locale)
  }
})
