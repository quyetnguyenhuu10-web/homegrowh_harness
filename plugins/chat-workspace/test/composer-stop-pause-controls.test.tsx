import { expect, test } from "bun:test"
import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { Window } from "happy-dom"
import { ChatComposer } from "../../../package/chat-ui-react/src/presentation/chat_container/composer.public.js"
import { selectionCore } from "../../../package/chat-workspace/src/ui/presentation.public.js"
import { getLocale, setLocale } from "../../../package/chat-ui-react/src/i18n/locale.public.js"

const active = (pauseState?: "pausing" | "paused" | "resuming") => ({
  sendId: "send-1", startedAtMs: Date.now(), prompt: "Native job", pauseState,
})
const sessionButtons = (element: Element) => ({
  pause: element.querySelector<HTMLButtonElement>(".chat-composer__pause"),
  stop: element.querySelector<HTMLButtonElement>(".chat-composer__cancel"),
  send: element.querySelector<HTMLButtonElement>(".chat-composer__send"),
})

test("Clicking Pause immediately disables Stop; only native pause proof enables Resume", async () => {
  const dom = new Window()
  const previous = new Map<string, PropertyDescriptor | undefined>()
  const locale = getLocale()
  const previousAct = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT")
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true })
  for (const [key, value] of [
    ["window", dom], ["document", dom.document], ["HTMLElement", dom.HTMLElement],
    ["Node", dom.Node], ["Event", dom.Event], ["PointerEvent", dom.PointerEvent],
  ] as const) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, value })
  }
  const container = dom.document.createElement("main")
  dom.document.body.append(container)
  const root = createRoot(container)
  setLocale("vi")
  const entered: string[] = []
  let releasePause: (() => void) | undefined
  const pauseGate = new Promise<void>(resolve => { releasePause = resolve })
  try {
    const props = {
      selectionCore, composerItems: [], activeSession: active(),
      canCancel: true, inputBuffer: { push: async (input: { text?: string }) => {
        entered.push(input.text ?? "")
        return true
      } },
      onPause: () => pauseGate, onResume: async () => {},
    }
    await act(async () => { root.render(createElement(ChatComposer, props)) })
    expect(sessionButtons(container).pause?.disabled).toBe(false)
    expect(sessionButtons(container).stop?.disabled).toBe(false)
    expect(sessionButtons(container).send).toBeNull()
    await act(async () => { sessionButtons(container).pause?.click() })
    expect(sessionButtons(container).pause?.disabled).toBe(true)
    expect(sessionButtons(container).stop?.disabled).toBe(true)
    sessionButtons(container).stop?.click()
    expect(entered).toEqual([])
    releasePause?.()
    await act(async () => { await pauseGate })
    // ACK is only submission; Stop remains locked until native proof.
    expect(sessionButtons(container).stop?.disabled).toBe(true)
    await act(async () => { root.render(createElement(ChatComposer, {
      ...props, activeSession: active("paused"),
    })) })
    expect(sessionButtons(container).stop?.disabled).toBe(true)
    expect(sessionButtons(container).pause?.disabled).toBe(false)
    expect(sessionButtons(container).pause?.getAttribute("aria-label")).toBe("Tiếp tục")
    await act(async () => { sessionButtons(container).pause?.click() })
    expect(sessionButtons(container).stop?.disabled).toBe(true)
  } finally {
    await act(async () => { root.unmount() })
    setLocale(locale)
    if (previousAct) Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", previousAct)
    else Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT")
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    await dom.happyDOM.close()
  }
})

test("Clicking Stop immediately disables Pause and sends Cancel exactly once", async () => {
  const dom = new Window()
  const previous = new Map<string, PropertyDescriptor | undefined>()
  const previousAct = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT")
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true })
  for (const [key, value] of [
    ["window", dom], ["document", dom.document], ["HTMLElement", dom.HTMLElement],
    ["Node", dom.Node], ["Event", dom.Event],
  ] as const) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, value })
  }
  const container = dom.document.createElement("main")
  dom.document.body.append(container)
  const root = createRoot(container)
  const sent: unknown[] = []
  let pauseCalls = 0
  try {
    await act(async () => {
      root.render(createElement(ChatComposer, {
        selectionCore, composerItems: [], activeSession: active(), canCancel: true,
        inputBuffer: { push: async (item: unknown) => { sent.push(item); return true } },
        onPause: async () => { pauseCalls++ },
      }))
    })
    expect(sessionButtons(container).pause?.disabled).toBe(false)
    await act(async () => { sessionButtons(container).stop?.click() })
    expect(sessionButtons(container).stop?.disabled).toBe(true)
    expect(sessionButtons(container).pause?.disabled).toBe(true)
    sessionButtons(container).pause?.click()
    sessionButtons(container).stop?.click()
    expect(pauseCalls).toBe(0)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ type: "send", text: "/cancel", items: {} })
  } finally {
    await act(async () => { root.unmount() })
    if (previousAct) Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", previousAct)
    else Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT")
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    await dom.happyDOM.close()
  }
})
