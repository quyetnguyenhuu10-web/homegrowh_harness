import { isTextAppearance } from "@hh/desktop-protocol"
import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { createUiState } from "../../../backend/src/backend/ui_state.js"
import type { UiPreferences } from "../../../backend/src/backend/ui_state.contract.js"
import type { TextAppearance } from "@hh/desktop-protocol/types"

const appearance = (): TextAppearance => ({
  ai: { fontFamily: ' "Segoe UI", sans-serif ', color: "#aBc123" },
  user: { fontFamily: "", color: "" }, tool: { fontFamily: "monospace", color: "#123abc" },
  repository: { fontFamily: "Arial", color: "" }, conversation: { fontFamily: "", color: "#ffffff" },
})
const temporary = async (run: (root: string, path: string) => Promise<void>) => {
  const root = await mkdtemp(join(process.cwd(), "hh-text-appearance-"))
  try { await run(root, join(root, "tmp", "chat-workspace-ui.json")) }
  finally { await rm(root, { recursive: true, force: true }) }
}

test("old files keep appearance absent and bootstrap performs no migration writes", () => temporary(async (root, path) => {
  await createUiState(root, isTextAppearance)
  const content = JSON.stringify({ collapsedRepositories: [], preferences: {
    locale: "en", showTodoList: false, userBubbleColor: "#212225",
  } })
  await writeFile(path, content)
  const state = await createUiState(root, isTextAppearance)
  expect(state.preferences().textAppearance).toBeUndefined()
  expect(await readFile(path, "utf8")).toBe(content)
  await state.setCollapsed(["D:/repo"])
  expect(JSON.parse(await readFile(path, "utf8")).preferences.textAppearance).toBeUndefined()
}))

test("full overrides normalize, detach, serialize, survive restart and omitted unrelated writes", () => temporary(async (root, path) => {
  const state = await createUiState(root, isTextAppearance)
  const input = appearance()
  const first = state.setPreferences({ ...state.preferences(), textAppearance: input })
  input.ai.color = "#000000"
  const second = state.setPreferences({ locale: "en", showTodoList: false, userBubbleColor: "#abcdef" })
  await Promise.all([first, second, state.setCollapsed(["D:/repo"]), state.setConversation("conversation-1")])
  const expected = appearance()
  expected.ai = { fontFamily: '"Segoe UI", sans-serif', color: "#ABC123" }
  expected.tool.color = "#123ABC"; expected.conversation.color = "#FFFFFF"
  expect(state.preferences().textAppearance).toEqual(expected)
  state.preferences().textAppearance!.user.fontFamily = "mutated"
  const restarted = await createUiState(root, isTextAppearance)
  expect(restarted.preferences()).toMatchObject({ locale: "en", showTodoList: false,
    userBubbleColor: "#ABCDEF", textAppearance: expected })
  expect(JSON.parse(await readFile(path, "utf8")).preferences.textAppearance).toEqual(expected)
  const reset = appearance()
  for (const entry of Object.values(reset)) { entry.fontFamily = ""; entry.color = "" }
  await restarted.setPreferences({ ...restarted.preferences(), textAppearance: reset })
  expect((await createUiState(root, isTextAppearance)).preferences().textAppearance).toEqual(reset)
}))

test("Web keyword color persists independently and older profiles remain unchanged", () => temporary(async (root, path) => {
  const state = await createUiState(root, isTextAppearance)
  expect(state.preferences().webKeywordColor).toBeUndefined()
  await state.setPreferences({ ...state.preferences(), webKeywordColor: "#1a2b3c" })
  expect(state.preferences().webKeywordColor).toBe("#1A2B3C")
  const file = JSON.parse(await readFile(path, "utf8"))
  expect(file.preferences.webKeywordColor).toBe("#1A2B3C")
  await state.setPreferences({ locale: "en", showTodoList: true, userBubbleColor: "#212225" })
  const restarted = await createUiState(root, isTextAppearance)
  expect(restarted.preferences().webKeywordColor).toBe("#1A2B3C")
  await restarted.setPreferences({ ...restarted.preferences(), webKeywordColor: "" })
  expect((await createUiState(root, isTextAppearance)).preferences().webKeywordColor).toBe("")
  const before = await readFile(path, "utf8")
  for (const invalid of ["red", "#fff", "#12345678", "var(--x)", null]) {
    expect(() => restarted.setPreferences({ ...restarted.preferences(),
      webKeywordColor: invalid } as UiPreferences)).toThrow(TypeError)
    expect(await readFile(path, "utf8")).toBe(before)
  }
}))

test("invalid appearance writes reject without changing memory or disk", () => temporary(async (root, path) => {
  const state = await createUiState(root, isTextAppearance)
  await state.setPreferences({ ...state.preferences(), textAppearance: appearance() })
  const before = await readFile(path, "utf8")
  const preferences = state.preferences()
  for (const invalid of [null, [], {}, { ai: { fontFamily: "", color: "" } },
    { ...appearance(), user: { fontFamily: "Arial; color:red", color: "" } },
    { ...appearance(), tool: { fontFamily: "", color: "#fff" } },
    { ...appearance(), tool: { fontFamily: "x".repeat(161), color: "" } }]) {
    expect(() => state.setPreferences({ ...preferences, textAppearance: invalid } as UiPreferences)).toThrow(TypeError)
    expect(state.preferences()).toEqual(preferences)
    expect(await readFile(path, "utf8")).toBe(before)
  }
}))
