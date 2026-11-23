import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { isRequest } from "../../../package/desktop_protocol/src/protocol.public.js"
import { PersonalizationWorkspace } from
  "../../../package/chat-ui-react/src/presentation/personalization/workspace.public.js"
import { DEFAULT_USER_BUBBLE_COLOR, getUserBubbleColor, setUserBubbleColor } from
  "../../../package/chat-ui-react/src/presentation/personalization/appearance.public.js"
import { getLocale, setLocale } from "../../../package/chat-ui-react/src/i18n/locale.public.js"

test("color picker follows the actual appearance card and changes the renderer snapshot immediately", () => {
  const previousColor = getUserBubbleColor()
  const previousLocale = getLocale()
  try {
    setLocale("vi")
    const before = renderToStaticMarkup(createElement(PersonalizationWorkspace, { initialTab: "appearance" }))
    expect(before).toContain('type="color"')
    expect(before).toContain('hh-personalization__color-choice')
    expect(before).toContain("Màu nền tin nhắn của bạn")
    expect(before).toContain(previousColor)
    setUserBubbleColor("#007acc")
    expect(getUserBubbleColor()).toBe("#007ACC")
    const after = renderToStaticMarkup(createElement(PersonalizationWorkspace, { initialTab: "appearance" }))
    expect(after).toContain("#007ACC")
    setLocale("en")
    expect(renderToStaticMarkup(createElement(PersonalizationWorkspace, { initialTab: "appearance" })))
      .toContain("Your message bubble color")
    expect(() => setUserBubbleColor("red")).toThrow()
  } finally {
    setUserBubbleColor(previousColor)
    setLocale(previousLocale)
  }
})
