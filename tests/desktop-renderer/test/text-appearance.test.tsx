import { expect, test } from "bun:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { PersonalizationWorkspace } from "../../../package/chat-ui-react/src/presentation/personalization/workspace.public.js"
import { DEFAULT_TEXT_APPEARANCE, getTextAppearance, setTextAppearance, subscribeTextAppearance,
  isTextAppearance } from "../../../package/chat-ui-react/src/presentation/personalization/appearance.public.js"
import { isTextAppearance as isWireTextAppearance } from "../../../package/desktop_protocol/src/protocol.public.js"
import { getLocale, setLocale } from "../../../package/chat-ui-react/src/i18n/locale.public.js"

test("text appearance defaults leave all five areas unmodified and snapshots are immutable", () => {
  const previous = getTextAppearance()
  let changes = 0
  const unsubscribe = subscribeTextAppearance(() => changes++)
  try {
    setTextAppearance(DEFAULT_TEXT_APPEARANCE)
    changes = 0
    const input = { ...DEFAULT_TEXT_APPEARANCE, ai: { fontFamily: "  Courier New  ", color: "#aabbcc" } }
    setTextAppearance(input)
    expect(getTextAppearance().ai).toEqual({ fontFamily: "Courier New", color: "#AABBCC" })
    expect(getTextAppearance().user).toEqual({ fontFamily: "", color: "" })
    input.ai.color = "#000000"
    expect(getTextAppearance().ai.color).toBe("#AABBCC")
    expect(Object.isFrozen(getTextAppearance())).toBe(true)
    expect(Object.isFrozen(getTextAppearance().ai)).toBe(true)
    const same = getTextAppearance()
    setTextAppearance({ ...same })
    expect(getTextAppearance()).toBe(same)
    expect(changes).toBe(1)
  } finally { unsubscribe(); setTextAppearance(previous) }
})

test("renderer and wire agree on manual font names/stacks and reject invalid preferences", () => {
  const previous = getTextAppearance()
  try {
    const cases = ["Segoe UI", "Arial, sans-serif", "Noto Sans Việt", "", "x".repeat(160),
      "x".repeat(161), "Arial; color:red", "url(https://x)", "bad\\name", "bad\nfont", "bad\u0081font"]
    for (const fontFamily of cases) {
      const input = { ...DEFAULT_TEXT_APPEARANCE, repository: { fontFamily, color: "#123456" } }
      expect(isTextAppearance(input)).toBe(isWireTextAppearance(input))
    }
    for (const color of ["red", "#123", "url(x)", "#FFFFFF00"]) {
      const input = { ...DEFAULT_TEXT_APPEARANCE, tool: { fontFamily: "Arial", color } }
      expect(isTextAppearance(input)).toBe(false)
      expect(() => setTextAppearance(input)).toThrow()
      expect(getTextAppearance()).toBe(previous)
    }
    expect(isTextAppearance({ ai: { fontFamily: "Arial", color: "" } })).toBe(false)
  } finally { setTextAppearance(previous) }
})

test("Appearance offers five font/color controls without reset buttons and also includes conversation display", () => {
  const previous = getTextAppearance(), locale = getLocale()
  try {
    setTextAppearance(DEFAULT_TEXT_APPEARANCE)
    for (const language of ["vi", "en"] as const) {
      setLocale(language)
      const html = renderToStaticMarkup(createElement(PersonalizationWorkspace, { initialTab: "appearance" }))
      expect((html.match(/data-text-appearance=/g) ?? []).length).toBe(5)
      expect((html.match(/role="combobox"/g) ?? []).length).toBe(5)
      expect(html).not.toContain("<datalist")
      expect(html).not.toContain("<select")
      expect((html.match(/type="color"/g) ?? []).length).toBe(6)
      expect(html).not.toContain("hh-personalization__text-reset")
      expect((html.match(/role="switch"/g) ?? []).length).toBe(2)
      expect(html).toContain(language === "vi" ? "Segoe UI (Mặc định)" : "Segoe UI (Default)")
      expect(html).toContain('hh-personalization__font-toggle')
      expect(html).toContain('aria-haspopup="listbox"')
      expect(html).not.toContain('hh-personalization__text-help')
      expect(html).toContain(language === "vi" ? "Tên repo trong điều hướng" : "Repository names in navigation")
      expect(html).toContain(language === "vi" ? "Tên hội thoại trong điều hướng" : "Conversation names in navigation")
    }
  } finally { setTextAppearance(previous); setLocale(locale) }
})
