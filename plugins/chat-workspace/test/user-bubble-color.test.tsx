import { isTextAppearance } from "@hh/desktop-protocol"
import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { createUiState } from "../../../backend/src/backend/ui_state.js"
import { isRequest } from "../../../package/desktop_protocol/src/protocol.public.js"
import { PersonalizationWorkspace } from
  "../../../package/chat-ui-react/src/presentation/personalization/workspace.public.js"
import { DEFAULT_USER_BUBBLE_COLOR, getUserBubbleColor, setUserBubbleColor } from
  "../../../package/chat-ui-react/src/presentation/personalization/appearance.public.js"
import { getLocale, setLocale } from "../../../package/chat-ui-react/src/i18n/locale.public.js"

test("bubble color uses the existing Chat Workspace tmp UI preferences across restarts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hh-user-bubble-"))
  try {
    const state = await createUiState(dir, isTextAppearance)
    expect(state.preferences().userBubbleColor).toBe(DEFAULT_USER_BUBBLE_COLOR)
    await state.setPreferences({ locale: "en", showTodoList: false, userBubbleColor: "#007aCc" })
    const path = join(dir, "tmp", "chat-workspace-ui.json")
    const contents = JSON.parse(await readFile(path, "utf8"))
    expect(contents.preferences).toEqual({
      locale: "en", showTodoList: false, showThinking: true, userBubbleColor: "#007ACC",
      maxRequestRetries: 0,
    })
    const restart = await createUiState(dir, isTextAppearance)
    expect(restart.preferences()).toEqual(contents.preferences)
    expect(isRequest({ method: "set_ui_preferences", preferences: restart.preferences() })).toBe(true)
    expect(isRequest({ method: "pause", conversationId: "owner", sendId: "send" })).toBe(true)
    expect(isRequest({ method: "resume", conversationId: "owner", sendId: "send" })).toBe(true)
    expect(isRequest({ method: "stop", conversationId: "owner", sendId: "send" })).toBe(false)
    expect(isRequest({ method: "set_ui_preferences", preferences: {
      ...restart.preferences(), showThinking: false,
    } })).toBe(true)
    expect(isRequest({ method: "set_ui_preferences", preferences: {
      ...restart.preferences(), showThinking: "false",
    } })).toBe(false)
    expect(isRequest({ method: "set_ui_preferences", preferences: {
      ...restart.preferences(), userBubbleColor: "url(javascript:alert(1))",
    } })).toBe(false)
    expect(() => restart.setPreferences({
      ...restart.preferences(), userBubbleColor: "transparent",
    })).toThrow()
  } finally { await rm(dir, { recursive: true, force: true }) }
})

test("previous Chat Workspace tmp data without color restores the original bubble color", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hh-user-bubble-old-"))
  try {
    await mkdir(join(dir, "tmp"), { recursive: true })
    await writeFile(join(dir, "tmp", "chat-workspace-ui.json"),
      JSON.stringify({ preferences: { locale: "en", showTodoList: false } }))
    expect((await createUiState(dir, isTextAppearance)).preferences()).toEqual({
      locale: "en", showTodoList: false, showThinking: true, userBubbleColor: DEFAULT_USER_BUBBLE_COLOR,
      maxRequestRetries: 0,
    })
  } finally { await rm(dir, { recursive: true, force: true }) }
})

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
