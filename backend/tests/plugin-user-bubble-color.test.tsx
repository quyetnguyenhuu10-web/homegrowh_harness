import { isTextAppearance } from "@hh/desktop-protocol"
import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { createUiState } from "../src/backend/ui_state.js"
import { isRequest } from "../../package/desktop_protocol/src/protocol.public.js"
import { PersonalizationWorkspace } from
  "../../package/chat-ui-react/src/presentation/personalization/workspace.public.js"
import { DEFAULT_USER_BUBBLE_COLOR, getUserBubbleColor, setUserBubbleColor } from
  "../../package/chat-ui-react/src/presentation/personalization/appearance.public.js"
import { getLocale, setLocale } from "../../package/chat-ui-react/src/i18n/locale.public.js"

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
