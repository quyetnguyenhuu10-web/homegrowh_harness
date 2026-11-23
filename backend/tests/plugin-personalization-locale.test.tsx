import { isTextAppearance } from "@hh/desktop-protocol"
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { act, createElement, useState } from "react"
import { createRoot } from "react-dom/client"
import { renderToStaticMarkup } from "react-dom/server"
import { Window } from "happy-dom"
import { getLocale, setLocale, translate } from "../../package/chat-ui-react/src/i18n/locale.public.js"
import { PersonalizationWorkspace } from "../../package/chat-ui-react/src/presentation/personalization/workspace.public.js"
import { HomeRail } from "../../package/chat-ui-react/src/presentation/navigation/home_rail.js"
import { createUiState } from "../src/backend/ui_state.js"
import { getTodoListVisible, setTodoListVisible, getThinkingVisible, setThinkingVisible,
  getWebKeywordColor, setWebKeywordColor } from
  "../../package/chat-ui-react/src/presentation/personalization/appearance.public.js"

test("language, Todo and Thinking preferences persist in Chat Workspace tmp and reload after restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hh-ui-preferences-"))
  const former = getLocale()
  const previousTodo = getTodoListVisible()
  const previousThinking = getThinkingVisible()
  try {
    const host = await createUiState(dir, isTextAppearance)
    expect(host.preferences()).toMatchObject({ locale: "vi", showTodoList: true, showThinking: true })
    setLocale("en"); setTodoListVisible(false); setThinkingVisible(false)
    expect(getLocale()).toBe("en")
    expect(getTodoListVisible()).toBe(false)
    expect(getThinkingVisible()).toBe(false)
    await host.setPreferences({ ...host.preferences(), locale: getLocale(),
      showTodoList: getTodoListVisible(), showThinking: getThinkingVisible() })
    const raw = JSON.parse(await readFile(join(dir, "tmp", "chat-workspace-ui.json"), "utf8"))
    expect(raw.preferences).toMatchObject({ locale: "en", showTodoList: false, showThinking: false })
    const restarted = await createUiState(dir, isTextAppearance)
    expect(restarted.preferences()).toMatchObject({ locale: "en", showTodoList: false, showThinking: false })
    await restarted.setCollapsed(["D:\\repo-a"])
    expect((await createUiState(dir, isTextAppearance)).preferences()).toMatchObject({ locale: "en", showTodoList: false, showThinking: false })
    expect(() => restarted.setPreferences({ ...restarted.preferences(), locale: "xx" as "vi" })).toThrow()
    expect(() => restarted.setPreferences({ ...restarted.preferences(), showThinking: "false" as unknown as boolean })).toThrow()
  } finally {
    setLocale(former)
    setTodoListVisible(previousTodo)
    setThinkingVisible(previousThinking)
    await rm(dir, { recursive: true, force: true })
  }
})
