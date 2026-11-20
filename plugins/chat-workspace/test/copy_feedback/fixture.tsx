import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { flushSync } from "react-dom"
import { renderTool } from "../../../../package/chat-ui-react/src/presentation/chat_container/container.public.js"
import { CodePane } from "../../../../package/chat-ui-react/src/presentation/tools/presentation.shared_leaf.js"
import { UserMessageActions } from "../../../../package/chat-ui-react/src/presentation/chat_container/user_message_actions.js"

declare global {
  interface Window { copyFeedbackRegression: Promise<string> }
}

window.copyFeedbackRegression = (async () => {
  const assert = (condition: unknown, message: string): void => {
    if (!condition) throw Error(message)
  }
  const realSetTimeout = window.setTimeout.bind(window)
  const realClearTimeout = window.clearTimeout.bind(window)
  const settle = () => new Promise<void>(resolve => realSetTimeout(resolve, 20))
  // Only intercept the UI feedback interval; React/Pierre/Xterm retain native scheduling.
  let now = 0, timerId = -1
  const timers = new Map<number, { at: number; callback: () => void }>()
  window.setTimeout = ((callback: TimerHandler, delay?: number, ...args: unknown[]): number => {
    if (delay !== 1500 || typeof callback !== "function") return realSetTimeout(callback, delay, ...args)
    const id = timerId--
    timers.set(id, { at: now + delay, callback: () => { callback(...args) } })
    return id
  }) as typeof window.setTimeout
  window.clearTimeout = id => {
    if (id !== undefined && timers.delete(id)) return
    realClearTimeout(id)
  }
  const advance = async (ms: number) => {
    now += ms
    for (const [id, timer] of [...timers]) {
      if (timer.at > now) continue
      timers.delete(id)
      flushSync(timer.callback)
    }
    await settle()
  }
  let fail = false, deferred: (() => void) | undefined, defer = false
  const writes: string[] = []
  const copyText = async (value: string) => {
    if (fail) throw Error("clipboard denied")
    if (defer) await new Promise<void>(resolve => { deferred = resolve })
    writes.push(value)
  }
  const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, "clipboard")
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: copyText } })
  const mount = document.getElementById("root")!
  const root = createRoot(mount)
  const cases = [
    ["edit", renderTool("edit", { path: "a.ts", oldContent: "old", newContent: "new" }, undefined, undefined, copyText)],
    ["write", renderTool("write", { path: "b.ts", content: "written" }, undefined, undefined, copyText)],
    ["shell", renderTool("Shell", { command: "echo copy", output: "copied output" }, undefined, undefined, copyText)],
    ["run", renderTool("TerminalRun", { action: "run", arguments: { command: "echo run" }, result: { output: "run output" }, success: true }, undefined, undefined, copyText)],
    ["write-terminal", renderTool("TerminalWrite", { action: "write", arguments: { command: "echo next" }, result: { output: "next output" }, success: true }, undefined, undefined, copyText)],
    ["manager", renderTool("TerminalManager", { action: "manager", arguments: { terminalId: "terminal-1" }, result: { commands: [] }, success: true }, undefined, undefined, copyText)],
    ["pane", <CodePane content="plain output"/>],
    ["user", <UserMessageActions content="User message to copy" timestampMs={1793254898675} copyText={copyText}/>],
  ] as const
  try {
    flushSync(() => root.render(<StrictMode><div className="hh-chat-container">
      {cases.map(([name, element]) => <div data-case={name} key={name}>{element}</div>)}
    </div></StrictMode>))
    for (const header of mount.querySelectorAll<HTMLButtonElement>(".tool-header[aria-expanded=false]"))
      flushSync(() => header.click())
    await settle()
    for (const name of ["edit", "write"]) {
      const bubble = mount.querySelector<HTMLElement>(`[data-case="${name}"] .file-diff-bubble`)
      const container = bubble?.querySelector<HTMLElement>("diffs-container")
      const shadow = container?.shadowRoot
      const body = bubble?.querySelector<HTMLElement>(".file-diff-bubble__body")
      assert(bubble && body && container && shadow,
        `${name}: opened disclosure has no mounted diff bubble/shadow root`)
      assert(shadow!.adoptedStyleSheets.length > 0,
        `${name}: Pierre did not receive core styles`)
      const fallback = bubble!.querySelector<HTMLElement>(".file-diff-bubble__fallback")
      const expected = name === "edit" ? "new" : "written"
      const pierreVisible = Boolean(shadow!.querySelector("pre")?.textContent?.includes(expected))
      const fallbackVisible = Boolean(fallback && fallback.textContent?.includes(expected)
        && getComputedStyle(fallback).display !== "none" && fallback.getBoundingClientRect().height >= 20)
      assert(body!.getBoundingClientRect().height >= 20 && (pierreVisible || fallbackVisible),
        `${name}: disclosure contains neither Pierre code nor visible native-content fallback`)
    }
    const buttons = [...mount.querySelectorAll<HTMLButtonElement>(".file-diff-bubble__copy,.shell-tool__copy,.tool-code-panel__copy,.user-message__copy")]
    assert(buttons.length === 12, `expected 12 copy controls across 8 families, got ${buttons.length}`)
    const original = buttons.map(button => ({ icon: button.querySelector("svg")!.innerHTML,
      title: button.title, label: button.getAttribute("aria-label") }))
    const click = async (button: HTMLButtonElement) => {
      flushSync(() => button.click())
      await settle()
    }
    for (const [index, button] of buttons.entries()) {
      await click(button)
      assert(button.querySelector("svg")!.innerHTML !== original[index]!.icon, `button ${index}: no success tick`)
    }
    await advance(1500)
    for (const [index, button] of buttons.entries()) {
      assert(button.querySelector("svg")!.innerHTML === original[index]!.icon, `button ${index}: tick did not return to copy`)
      assert(button.title === original[index]!.title && button.getAttribute("aria-label") === original[index]!.label,
        `button ${index}: accessible label/title did not reset`)
    }
    assert(writes.includes("echo copy") && writes.includes("copied output") && writes.includes("+ new\n- old")
      && writes.includes("User message to copy"),
      "clipboard payloads changed")
    const first = buttons[0]!, second = buttons[1]!
    await click(first)
    await advance(1000)
    await click(first)
    await advance(500)
    assert(first.querySelector("svg")!.innerHTML !== original[0]!.icon, "second success did not restart feedback interval")
    assert(second.querySelector("svg")!.innerHTML === original[1]!.icon, "feedback leaked to another button")
    await advance(1000)
    assert(first.querySelector("svg")!.innerHTML === original[0]!.icon, "repeated copy never reset")
    fail = true
    await click(first)
    assert(first.querySelector("svg")!.innerHTML === original[0]!.icon && timers.size === 0, "failed copy showed success or leaked a timer")
    fail = false
    await click(first)
    assert(timers.size === 1, "success must own one timer")
    defer = true
    await click(second)
    flushSync(() => root.unmount())
    assert(timers.size === 0, "unmount did not clear the feedback timer")
    deferred?.()
    await settle()
    assert(timers.size === 0, "late clipboard completion scheduled feedback after unmount")
    return "PASS 12 copy controls including user messages: tick reset, labels, payloads, repeated success, independent state, failure, StrictMode and unmount cleanup"
  } finally {
    flushSync(() => root.unmount())
    window.setTimeout = realSetTimeout
    window.clearTimeout = realClearTimeout
    if (clipboardDescriptor) Object.defineProperty(navigator, "clipboard", clipboardDescriptor)
    else Reflect.deleteProperty(navigator, "clipboard")
  }
})()
