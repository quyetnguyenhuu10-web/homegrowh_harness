import { expect, test } from "bun:test"
import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { Window } from "happy-dom"
import { PersonalizationWorkspace } from "../../../package/chat-ui-react/src/presentation/personalization/workspace.public.js"
import { DEFAULT_TEXT_APPEARANCE, getTextAppearance, setTextAppearance } from "../../../package/chat-ui-react/src/presentation/personalization/appearance.public.js"
import { getLocale, setLocale } from "../../../package/chat-ui-react/src/i18n/locale.public.js"

test("font picker uses a portaled CSS listbox, supports click/keyboard and never mounts native options", async () => {
  const win = new Window(), previous = getTextAppearance(), locale = getLocale()
  const keys = ["window", "document", "navigator", "Node", "Element", "HTMLElement", "IS_REACT_ACT_ENVIRONMENT"] as const
  const descriptors = keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true,
    value: key === "IS_REACT_ACT_ENVIRONMENT" ? true : key === "window" ? win : win[key as keyof Window] })
  const mount = win.document.createElement("div"); win.document.body.append(mount)
  const root = createRoot(mount as unknown as HTMLElement)
  const paint = async (run: () => void) => { await act(async () => { run(); await Bun.sleep(5) }) }
  try {
    setLocale("vi"); setTextAppearance(DEFAULT_TEXT_APPEARANCE)
    await paint(() => root.render(createElement(PersonalizationWorkspace, { initialTab: "appearance",
      customFonts: [{ id: "a".repeat(64), family: "HHFont_" + "a".repeat(64), name: "Imported.woff2", format: "woff2", size: 256 }] })))
    expect(mount.querySelector("datalist, select")).toBeNull()
    const card = mount.querySelector('[data-text-appearance="ai"]')!
    const toggle = card.querySelector(".hh-personalization__font-toggle")!
    const input = card.querySelector('[role="combobox"]')!
    expect((input as HTMLInputElement).value).toBe("Segoe UI (Mặc định)")
    expect(card.querySelector(".hh-personalization__text-reset")).toBeNull()
    await paint(() => (toggle as unknown as HTMLButtonElement).click())
    const menu = win.document.querySelector('[role="listbox"]')!
    expect(menu.parentElement).toBe(win.document.body)
    expect(menu.className).toBe("hh-personalization__font-menu")
    expect(menu.textContent).toContain("Imported")
    expect(menu.querySelector(".hh-personalization__font-option-tag")).toBeNull()
    expect(menu.textContent).not.toContain("Đã nạp")
    expect(menu.querySelector('[data-font-value=""]')?.textContent).toContain("Segoe UI (Mặc định)")
    expect(mount.querySelector(".hh-personalization__selected-font")).toBeNull()
    expect(input.getAttribute("aria-expanded")).toBe("true")
    const arial = menu.querySelector('[data-font-value="Arial"]')!
    await paint(() => (arial as unknown as HTMLButtonElement).click())
    expect(getTextAppearance().ai.fontFamily).toBe("Arial")
    expect(win.document.querySelector('[role="listbox"]')).toBeNull()
    await paint(() => (toggle as unknown as HTMLButtonElement).click())
    const uploaded = win.document.querySelector('[role="listbox"] [data-font-value^="HHFont_"]')!
    await paint(() => (uploaded as unknown as HTMLButtonElement).click())
    expect((input as unknown as HTMLInputElement).value).toBe("Imported")
    expect(getTextAppearance().ai.fontFamily).toBe("HHFont_" + "a".repeat(64))
    await paint(() => (input as unknown as HTMLInputElement).blur())
    expect(getTextAppearance().ai.fontFamily).toBe("HHFont_" + "a".repeat(64))
    await paint(() => (toggle as unknown as HTMLButtonElement).click())
    await paint(() => input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "End", bubbles: true })))
    expect(input.getAttribute("aria-activedescendant")).toBeTruthy()
    await paint(() => input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true })))
    expect(getTextAppearance().ai.fontFamily).toBe("monospace")
    await paint(() => (toggle as unknown as HTMLButtonElement).click())
    await paint(() => input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true })))
    expect(input.getAttribute("aria-expanded")).toBe("false")
    expect(getTextAppearance().ai.fontFamily).toBe("monospace")
    await paint(() => (toggle as HTMLButtonElement).click())
    const defaultOption = win.document.querySelector('[role="listbox"] [data-font-value=""]')!
    await paint(() => (defaultOption as HTMLButtonElement).click())
    expect(getTextAppearance().ai.fontFamily).toBe("")
    expect((input as HTMLInputElement).value).toBe("Segoe UI (Mặc định)")
    expect(mount.textContent).not.toContain("Chọn font gợi ý, nhập tên font đã cài")
  } finally {
    await paint(() => root.unmount())
    setTextAppearance(previous); setLocale(locale)
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    await win.happyDOM.close()
  }
})
