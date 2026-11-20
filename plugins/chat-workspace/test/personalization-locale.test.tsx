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
import { getLocale, setLocale, translate } from "../../../package/chat-ui-react/src/i18n/locale.public.js"
import { PersonalizationWorkspace } from "../../../package/chat-ui-react/src/presentation/personalization/workspace.public.js"
import { HomeRail } from "../../../package/chat-ui-react/src/presentation/navigation/home_rail.js"
import { createUiState } from "../../../backend/src/backend/ui_state.js"
import { getTodoListVisible, setTodoListVisible, getThinkingVisible, setThinkingVisible,
  getWebKeywordColor, setWebKeywordColor } from
  "../../../package/chat-ui-react/src/presentation/personalization/appearance.public.js"

test("locale JSON packs have identical keys and substitution placeholders", () => {
  const load = (code: string) => JSON.parse(readFileSync(new URL(
    `../../../package/chat-ui-react/src/i18n/${code}.json`, import.meta.url), "utf8")) as Record<string, string>
  const vi = load("vi"), en = load("en")
  expect(Object.keys(vi).sort()).toEqual(Object.keys(en).sort())
  expect(Object.keys(vi).length).toBeGreaterThan(100)
  for (const key of Object.keys(vi)) {
    const placeholders = (value: string) => [...value.matchAll(/\\{([A-Za-z_][A-Za-z0-9_]*)\\}/g)]
      .map(match => match[1]).sort()
    expect(placeholders(en[key]!)).toEqual(placeholders(vi[key]!))
  }
})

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

test("bundled Vietnamese and English dictionaries switch synchronously without restarting", () => {
  const former = getLocale()
  try {
    setLocale("vi")
    expect(translate("personalization.languageTitle")).toBe("Ngôn ngữ hiển thị")
    setLocale("en")
    expect(translate("personalization.languageTitle")).toBe("Display language")
    expect(translate("nav.actions", { name: "Demo" })).toBe("Conversation actions: Demo")
    expect(translate("queue.count", { count: 3 })).toBe("Queued messages: 3")
    setLocale("vi")
    expect(translate("queue.count", { count: 3 })).toBe("Tin nhắn chờ: 3 tin")
  } finally { setLocale(former) }
})

test("personalization follows MCP's two pane geometry with a flag and a chevron", () => {
  const previous = getLocale()
  try {
    setLocale("vi")
    const vi = renderToStaticMarkup(createElement(PersonalizationWorkspace))
    expect(vi).toContain("Ngôn ngữ hiển thị")
    expect(vi).toContain("Chọn ngôn ngữ của bạn")
    expect(vi).toContain('data-flag="vi"')
    expect(vi).toContain('hh-personalization__picker hh-personalization__language-picker')
    const languageChoice = vi.slice(vi.indexOf('aria-label="Chọn ngôn ngữ"'))
    expect(languageChoice.indexOf('data-flag="vi"')).toBeLessThan(languageChoice.indexOf('<span>Tiếng Việt</span>'))
    expect(languageChoice.indexOf('<span>Tiếng Việt</span>')).toBeLessThan(languageChoice.indexOf('hh-personalization__chevron'))
    expect(vi).toContain('fill="#DA251D"')
    expect(vi).toContain('fill="#FFFF00"')
    expect(vi).not.toContain("🇻🇳")
    expect(vi).toContain('aria-haspopup="listbox"')
    expect(vi).toContain('hh-personalization__navigation')
    expect(vi).toContain('hh-personalization__main')
    expect(vi).not.toContain('class="hh-personalization__toggle-track"')
    const appearance = renderToStaticMarkup(createElement(PersonalizationWorkspace, {
      initialTab: "conversation",
    }))
    expect(appearance).toContain('class="hh-personalization__toggle-track"')
    expect(appearance).toContain('role="switch"')
    expect(appearance).toContain('aria-label="Hiển thị danh sách công việc"')
    expect(appearance).toContain('aria-label="Hiển thị nội dung suy nghĩ"')
    expect((appearance.match(/role="switch"/g) ?? [])).toHaveLength(2)
    expect(vi).not.toContain('class="hh-personalization__nav-active" aria-current="page"><svg')
    expect(vi).not.toContain('<h2><svg')
    expect(vi).not.toContain('list-todo')
    setLocale("en")
    const en = renderToStaticMarkup(createElement(PersonalizationWorkspace))
    expect(en).toContain("Display language")
    expect(en).toContain("Choose your language")
    expect(en).toContain('data-flag="en"')
    expect(en).toContain('fill="#012169"')
    expect(en).toContain('stroke="#C8102E"')
    expect(en).not.toContain("🇬🇧")
    const rail = renderToStaticMarkup(createElement(HomeRail, { activeView: "personalization", onOpenPersonalization() {} }))
    expect(rail).toContain('aria-current="page"')
    expect(rail).toContain("Settings")
  } finally { setLocale(previous) }
})

test("Web search keyword color is independent and has a localized Appearance control", () => {
  const originalLocale = getLocale(), originalColor = getWebKeywordColor()
  try {
    setWebKeywordColor("#a1b2c3")
    expect(getWebKeywordColor()).toBe("#A1B2C3")
    setLocale("vi")
    const vi = renderToStaticMarkup(createElement(PersonalizationWorkspace, { initialTab: "appearance" }))
    const card = vi.slice(vi.indexOf("data-appearance-web-keyword-color"), vi.indexOf("data-appearance-web-keyword-color") + 700)
    expect(card).toContain('aria-label="Màu từ khóa tool Web"')
    expect(card).toContain('value="#A1B2C3"')
    expect(() => setWebKeywordColor("#fff")).toThrow(TypeError)
    setLocale("en")
    const en = renderToStaticMarkup(createElement(PersonalizationWorkspace, { initialTab: "appearance" }))
    expect(en).toContain('aria-label="Web tool keyword color"')
  } finally { setWebKeywordColor(originalColor); setLocale(originalLocale) }
})

test("Retry count is a bounded stepper instead of a dropdown", () => {
  const html = renderToStaticMarkup(createElement(PersonalizationWorkspace, {
    maxRequestRetries: 3, initialTab: "session", onMaxRequestRetriesChange() {},
  }))
  expect(html).toContain('hh-personalization__retry-picker')
  expect(html).toContain('class="hh-personalization__stepper" role="group"')
  expect(html).toContain('aria-label="Giảm số lần thử lại Request"')
  expect(html).toContain('aria-label="Tăng số lần thử lại Request"')
  expect(html).toContain('>3</output>')
  expect((html.match(/class="hh-personalization__stepper-button"/g) ?? [])).toHaveLength(2)
  expect(html).not.toContain('hh-personalization__choice hh-personalization__stepper-button')
  expect(html).not.toContain('hh-personalization__retry-picker" aria-haspopup="listbox"')
  expect(html).not.toContain("<select")
  expect(html).not.toContain("<option")
  const styles = readFileSync(new URL("../../../package/chat-ui-react/src/presentation/personalization/workspace.css", import.meta.url), "utf8")
  expect(styles).toContain(".hh-personalization__stepper { background:rgba(255,255,255,.045); border:1px solid rgba(255,255,255,.06); border-radius:9px; }")
  expect(styles).not.toContain(".hh-personalization__stop-picker")
  expect(styles).toContain(".hh-personalization__stepper-button:not(:disabled):hover { background:rgba(255,255,255,.065); }")
  expect(styles).toContain(".hh-personalization__choice:hover { background:rgba(255,255,255,.065); }")
  expect(styles).toContain(".hh-personalization__color-choice:hover { background:rgba(255,255,255,.065); }")
  expect(styles).toContain(".hh-personalization__language-picker .hh-personalization__choice { min-width:0; width:max-content; justify-content:flex-start; gap:6px; }")
  expect(styles).toContain(".hh-personalization__language-picker .hh-personalization__chevron { margin-left:0;")
  expect(styles).toContain("grid-template-columns:38px minmax(0,1fr) 38px;")
  expect(styles).toContain(".hh-personalization__stepper-button:disabled { color:#878787; opacity:1;")
  expect(styles).not.toContain(".hh-personalization__stepper-button:disabled { opacity:.35;")
})

test("Settings navigation merges conversation display into Appearance with only one mounted panel", () => {
  const former = getLocale()
  try {
    setLocale("vi")
    const html = renderToStaticMarkup(createElement(PersonalizationWorkspace, {
      maxRequestRetries: 3,
    }))
    expect(html).toContain("<h1>Chung</h1>")
    expect(html).toContain("Phiên làm việc")
    expect(html).toContain("Giao diện")
    expect(html).not.toContain("Giao diện hội thoại")
    expect((html.match(/class="hh-personalization__group-card"/g) ?? [])).toHaveLength(1)
    expect((html.match(/class="hh-personalization__card"/g) ?? [])).toHaveLength(1)
    expect((html.match(/aria-label="Ngôn ngữ hiển thị"/g) ?? []).length).toBeGreaterThan(0)
    expect(html).not.toContain('data-stop-behavior="pause"')
    expect(html).not.toContain('role="switch"')
    expect(html).not.toContain('type="color"')
    expect((html.match(/hh-personalization__nav-link/g) ?? [])).toHaveLength(2)
    expect((html.match(/role="tab"/g) ?? [])).toHaveLength(3)
    expect((html.match(/role="tabpanel"/g) ?? [])).toHaveLength(1)
    expect((html.match(/aria-selected="true"/g) ?? [])).toHaveLength(1)
    const session = renderToStaticMarkup(createElement(PersonalizationWorkspace, {
      maxRequestRetries: 3, initialTab: "session",
    }))
    expect(session).toContain("<h1>Phiên làm việc</h1>")
    expect(session).not.toContain('data-stop-behavior')
    expect(session).toContain(">3</output>")
    expect((session.match(/class="hh-personalization__card"/g) ?? [])).toHaveLength(1)
    expect(session).not.toContain('aria-label="Ngôn ngữ hiển thị"')
    expect(session).not.toContain('type="color"')
    const appearance = renderToStaticMarkup(createElement(PersonalizationWorkspace, {
      initialTab: "appearance",
    }))
    expect(appearance).toContain("<h1>Giao diện</h1>")
    expect(appearance).toContain("Font và màu chữ")
    expect(appearance).toContain("Font đã nạp")
    expect(appearance).toContain("Hiển thị")
    expect((appearance.match(/role="combobox"/g) ?? [])).toHaveLength(5)
    expect((appearance.match(/role="switch"/g) ?? [])).toHaveLength(2)
    expect((appearance.match(/type="color"/g) ?? [])).toHaveLength(7)
    expect(appearance).toContain('data-appearance-web-keyword-color')
    expect(appearance).toContain('aria-label="Màu từ khóa tool Web"')
    expect(appearance).not.toContain('data-stop-behavior')
    const legacy = renderToStaticMarkup(createElement(PersonalizationWorkspace, { initialTab: "conversation" }))
    expect(legacy).toContain("<h1>Giao diện</h1>")
    expect(legacy).toContain("Font và màu chữ")
    setLocale("en")
    const english = renderToStaticMarkup(createElement(PersonalizationWorkspace))
    expect(english).toContain("<h1>General</h1>")
    expect(english).toContain("Appearance")
    expect(english).not.toContain("Conversation appearance")
    expect(english).toContain("Sessions")
  } finally { setLocale(former) }
})

test("Settings sidebar switches real panels; no hidden panel or scroll-to-section fallback", async () => {
  const window = new Window()
  const keys = ["window", "document", "navigator", "Node", "Element", "HTMLElement",
    "IS_REACT_ACT_ENVIRONMENT"] as const
  const originals = keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const key of keys) Object.defineProperty(globalThis, key, {
    configurable: true, value: key === "IS_REACT_ACT_ENVIRONMENT" ? true
      : key === "window" ? window : window[key as keyof Window],
  })
  const mount = window.document.createElement("div")
  window.document.body.append(mount)
  const root = createRoot(mount as unknown as HTMLElement)
  const verify = (heading: string, cards: number, field: string, absent: string[]) => {
    expect(mount.querySelector(".hh-personalization__header h1")?.textContent).toBe(heading)
    expect(mount.querySelectorAll('[role="tabpanel"]')).toHaveLength(1)
    expect(mount.querySelectorAll(".hh-personalization__card")).toHaveLength(cards)
    expect(mount.querySelector(field)).not.toBeNull()
    for (const selector of absent) expect(mount.querySelector(selector)).toBeNull()
    const selected = mount.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')!
    expect(mount.querySelector('[role="tabpanel"]')?.getAttribute("aria-labelledby")).toBe(selected.id)
    expect(mount.querySelectorAll('[role="tab"][aria-selected="true"]')).toHaveLength(1)
  }
  const click = async (label: string) => {
    const button = [...mount.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      .find(tab => tab.textContent === label)
    expect(button).toBeDefined()
    await act(async () => { button!.click() })
  }
  try {
    setLocale("vi")
    await act(async () => { root.render(createElement(PersonalizationWorkspace, {
      maxRequestRetries: 3,
    })) })
    verify("Chung", 1, '[aria-label="Chọn ngôn ngữ"]', [
      ".hh-personalization__retry-picker", ".hh-personalization__color-choice",
    ])
    await click("Phiên làm việc")
    verify("Phiên làm việc", 1, ".hh-personalization__retry-picker", [
      '[aria-label="Chọn ngôn ngữ"]', ".hh-personalization__color-choice",
    ])
    expect(mount.querySelector('[data-stop-behavior]')).toBeNull()
    await click("Giao diện")
    verify("Giao diện", 10, ".hh-personalization__color-choice", [
      '[aria-label="Chọn ngôn ngữ"]', ".hh-personalization__retry-picker",
    ])
    expect(mount.querySelector('[role="switch"]')).not.toBeNull()
    expect(mount.querySelectorAll('[role="switch"]')).toHaveLength(2)
    expect(mount.querySelectorAll('[role="combobox"]')).toHaveLength(5)
    await click("Chung")
    verify("Chung", 1, '[aria-label="Chọn ngôn ngữ"]', [
      ".hh-personalization__retry-picker", ".hh-personalization__color-choice",
    ])
  } finally {
    await act(async () => { root.unmount() })
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    await window.happyDOM.close()
  }
})

test("Thinking visibility uses the existing pill switch and changes the shared renderer state", async () => {
  const window = new Window()
  const originalThinking = getThinkingVisible()
  const keys = ["window", "document", "navigator", "Node", "Element", "HTMLElement",
    "IS_REACT_ACT_ENVIRONMENT"] as const
  const originals = keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const key of keys) Object.defineProperty(globalThis, key, {
    configurable: true, value: key === "IS_REACT_ACT_ENVIRONMENT" ? true
      : key === "window" ? window : window[key as keyof Window],
  })
  const mount = window.document.createElement("div")
  window.document.body.append(mount)
  const root = createRoot(mount as unknown as HTMLElement)
  const changes: boolean[] = []
  try {
    setLocale("vi")
    setThinkingVisible(true)
    await act(async () => { root.render(createElement(PersonalizationWorkspace, {
      initialTab: "appearance",
      onShowThinkingChange(next) { changes.push(next) },
    })) })
    const toggle = mount.querySelector<HTMLInputElement>('[role="switch"][aria-label="Hiển thị nội dung suy nghĩ"]')
    expect(toggle).not.toBeNull()
    expect(toggle?.checked).toBe(true)
    expect(toggle?.nextElementSibling?.className).toBe("hh-personalization__toggle-track")
    await act(async () => { toggle!.click() })
    expect(getThinkingVisible()).toBe(false)
    expect(toggle?.checked).toBe(false)
    await act(async () => { toggle!.click() })
    expect(getThinkingVisible()).toBe(true)
    expect(toggle?.checked).toBe(true)
    expect(changes).toEqual([false, true])
  } finally {
    await act(async () => { root.unmount() })
    setThinkingVisible(originalThinking)
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    await window.happyDOM.close()
  }
})

test("Retry stepper increments, decrements and disables exactly at 0 and 5", async () => {
  const window = new Window()
  const previous = getLocale()
  const keys = ["window", "document", "navigator", "Node", "Element", "HTMLElement",
    "IS_REACT_ACT_ENVIRONMENT"] as const
  const originals = keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const key of keys) Object.defineProperty(globalThis, key, {
    configurable: true, value: key === "IS_REACT_ACT_ENVIRONMENT" ? true
      : key === "window" ? window : window[key as keyof Window],
  })
  const mount = window.document.createElement("div")
  window.document.body.append(mount)
  const root = createRoot(mount as unknown as HTMLElement)
  const changes: number[] = []
  function Fixture() {
    const [value, setValue] = useState(4)
    return createElement(PersonalizationWorkspace, {
      initialTab: "session", maxRequestRetries: value,
      onMaxRequestRetriesChange(next) { changes.push(next); setValue(next) },
    })
  }
  const decrease = () => mount.querySelector<HTMLButtonElement>(
    '[aria-label="Giảm số lần thử lại Request"]')!
  const increase = () => mount.querySelector<HTMLButtonElement>(
    '[aria-label="Tăng số lần thử lại Request"]')!
  const value = () => mount.querySelector(".hh-personalization__stepper-value")?.textContent
  try {
    setLocale("vi")
    await act(async () => { root.render(createElement(Fixture)) })
    expect(value()).toBe("4")
    expect(increase().disabled).toBe(false)
    await act(async () => { increase().click() })
    expect(value()).toBe("5")
    expect(increase().disabled).toBe(true)
    await act(async () => { increase().click() })
    expect(changes).toEqual([5])
    for (let count = 4; count >= 0; count--)
      await act(async () => { decrease().click() })
    expect(value()).toBe("0")
    expect(decrease().disabled).toBe(true)
    await act(async () => { decrease().click() })
    expect(changes).toEqual([5, 4, 3, 2, 1, 0])
  } finally {
    await act(async () => { root.unmount() })
    setLocale(previous)
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    await window.happyDOM.close()
  }
})
