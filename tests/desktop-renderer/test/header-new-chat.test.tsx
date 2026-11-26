import { selectionCore } from '../../../workspace-frontend/src/ui/presentation.public.js'
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { Window } from "happy-dom"
import { ChatContainer } from "./support/composed_chat_container.js"
import { createChatRenderBuffer } from "../../../workspace-frontend/src/ui/presentation.public.js"

test("header New Chat appears only when conversation navigation is collapsed, to the left of the title", async () => {
  const window = new Window()
  const keys = ["window", "document", "navigator", "Node", "Element", "HTMLElement",
    "ResizeObserver", "getComputedStyle", "IS_REACT_ACT_ENVIRONMENT"]
  const originals = keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true,
    value: key === "IS_REACT_ACT_ENVIRONMENT" ? true : key === "window" ? window
      : key === "getComputedStyle" ? window.getComputedStyle.bind(window)
      : key === "ResizeObserver" ? class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
      : window[key as keyof Window] })
  const frame = window.document.createElement("div")
  frame.className = "hh-ui hh-chat-layout"
  frame.setAttribute("data-navigation-open", "true")
  const mount = window.document.createElement("div")
  frame.append(mount)
  window.document.body.append(frame)
  const style = window.document.createElement("style")
  const css = readFileSync(new URL(
    "../../../package/chat-ui-react/src/presentation/chat_container/styles.css", import.meta.url), "utf8")
  style.textContent = css
  window.document.head.append(style)
  const root = createRoot(mount as unknown as HTMLElement)
  const requests: string[] = []
  try {
    await act(async () => { root.render(<ChatContainer selectionCore={selectionCore}
      conversationId="existing" conversationTitle="Conversation in repo A"
      renderBuffer={createChatRenderBuffer()} inputBuffer={{ push() {} }}
      onNewConversation={() => requests.push("create for repo A")}/>) })
    const header = mount.querySelector(".chat-header")!
    const button = header.querySelector<HTMLButtonElement>(".chat-header__new-chat")!
    expect(button).not.toBeNull()
    expect(header.firstElementChild).toBe(button)
    expect(button.nextElementSibling?.textContent).toBe("Conversation in repo A")
    expect(button.querySelector("svg")).not.toBeNull()
    expect(button.getAttribute("aria-label")).toBeTruthy()
    expect(window.getComputedStyle(button).display).toBe("none")
    frame.setAttribute("data-navigation-open", "false")
    expect(frame.getAttribute("data-navigation-open")).toBe("false")
    expect(button.closest(".hh-chat-layout")).toBe(frame)
    expect(frame.matches('.hh-chat-layout[data-navigation-open="false"]')).toBe(true)
    expect(button.classList.contains("chat-header__new-chat")).toBe(true)
    expect(css).toMatch(/\.hh-chat-layout\[data-navigation-open="false"\] \.chat-header__new-chat \{\s*display: grid;/u)
    await act(async () => { button.click() })
    expect(requests).toEqual(["create for repo A"])
    frame.setAttribute("data-navigation-open", "true")
    expect(frame.matches('.hh-chat-layout[data-navigation-open="false"]')).toBe(false)
    expect(window.getComputedStyle(button).display).toBe("none")
  } finally {
    await act(async () => { root.unmount() })
    for (const [key, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    await window.happyDOM.close()
  }
})

test("header action delegates to the existing new_conversation path with the currently opened conversation's repository", () => {
  const runtime = readFileSync(new URL("../../../workspace-frontend/src/ui/runtime.public.tsx", import.meta.url), "utf8")
  expect(runtime).toMatch(/onNewConversation=\{\(\) => \{\s*const selected = conversations\.find\(item => item\.id === view\.owner\)/u)
  expect(runtime).toContain('navigate({ type: "new_conversation", repositoryPath: selected.repositoryPath })')
})

test("conversation title fades only when clipped and reveals at the Host tab's 36px/s speed", async () => {
  const window = new Window()
  const keys = ["window", "document", "navigator", "Node", "Element", "HTMLElement",
    "ResizeObserver", "getComputedStyle", "IS_REACT_ACT_ENVIRONMENT"]
  const original = keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  const observers: (() => void)[] = []
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true,
    value: key === "IS_REACT_ACT_ENVIRONMENT" ? true : key === "window" ? window
      : key === "getComputedStyle" ? window.getComputedStyle.bind(window)
      : key === "ResizeObserver" ? class {
        constructor(private readonly callback: () => void) {}
        observe(element: Element) {
          if (element.matches(".chat-header__title, .chat-header__title-text"))
            observers.push(this.callback)
        }
        disconnect() {}
      } : window[key as keyof Window] })
  const mount = window.document.createElement("div")
  window.document.body.append(mount)
  const root = createRoot(mount as unknown as HTMLElement)
  try {
    await act(async () => { root.render(<ChatContainer selectionCore={selectionCore}
      conversationId="a" conversationTitle="A long project conversation title"
      renderBuffer={createChatRenderBuffer()} inputBuffer={{ push() {} }}/>) })
    const heading = mount.querySelector<HTMLElement>(".chat-header__title")!
    const text = heading.querySelector<HTMLElement>(".chat-header__title-text")!
    expect(heading.textContent).toBe("A long project conversation title")
    expect(heading.title).toBe("A long project conversation title")
    Object.defineProperty(heading, "clientWidth", { configurable: true, value: 120 })
    Object.defineProperty(text, "scrollWidth", { configurable: true, value: 300 })
    await act(async () => { for (const callback of observers) callback() })
    expect(heading.classList.contains("is-overflowing")).toBe(true)
    expect(heading.style.getPropertyValue("--chat-header-title-shift")).toBe("-180px")
    expect(heading.style.getPropertyValue("--chat-header-title-duration")).toBe("5000ms")
    Object.defineProperty(heading, "clientWidth", { configurable: true, value: 320 })
    await act(async () => { for (const callback of observers) callback() })
    expect(heading.classList.contains("is-overflowing")).toBe(false)
    expect(heading.style.getPropertyValue("--chat-header-title-duration")).toBe("")
    const css = readFileSync(new URL(
      "../../../package/chat-ui-react/src/presentation/chat_container/styles.css", import.meta.url), "utf8")
    expect(css).toContain("calc(100% - 18px)")
    expect(css).toContain(".chat-header__title.is-overflowing:hover .chat-header__title-text")
    expect(css).toContain("@media (prefers-reduced-motion: reduce)")
  } finally {
    await act(async () => { root.unmount() })
    for (const [key, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    await window.happyDOM.close()
  }
})
