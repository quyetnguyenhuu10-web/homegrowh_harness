import { expect, test } from "bun:test"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { Window } from "happy-dom"
import { selectionCore, createChatActivityBuffer, createChatRenderBuffer } from "../../../package/chat-workspace/src/ui/presentation.public.js"
import { ChatContainer } from "./support/composed_chat_container.js"
import type { ChatRenderItem } from "../../../package/chat-ui-react/src/presentation/chat_container/types.js"

const tool = (id: string, output: string): ChatRenderItem =>
  ({ type: "tool", id, name: "SessionPermissions", payload: { output } })

test("legacy status updates cannot create a tail row or remeasure unchanged historical tool runs", async () => {
  const window = new Window()
  const keys = ["window", "document", "navigator", "Node", "Element", "HTMLElement",
    "ResizeObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame",
    "IS_REACT_ACT_ENVIRONMENT"] as const
  const previous = keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true,
    value: key === "IS_REACT_ACT_ENVIRONMENT" ? true : key === "window" ? window
      : key === "getComputedStyle" ? window.getComputedStyle.bind(window)
      : key === "ResizeObserver" ? class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
      : key === "requestAnimationFrame" ? (callback: FrameRequestCallback) =>
        setTimeout(() => callback(performance.now()), 0)
      : key === "cancelAnimationFrame" ? (id: ReturnType<typeof setTimeout>) => clearTimeout(id)
      : window[key as keyof Window] })
  const host = window.document.createElement("div")
  window.document.body.append(host)
  const root = createRoot(host as unknown as HTMLElement)
  const activity = createChatActivityBuffer("Đang suy nghĩ")
  const buffer = createChatRenderBuffer([
    tool("history-tool", "old"),
    { type: "user", id: "boundary", content: "next operation" },
    tool("active-tool", "first"),
  ])
  try {
    await act(async () => {
      root.render(<ChatContainer selectionCore={selectionCore} renderBuffer={buffer}
        activityBuffer={activity} inputBuffer={{ push() {} }}/>)
    })
    const historyGroup = host.querySelector<HTMLElement>('[data-row-id="history-tool"]')!
    const historicalViewport = historyGroup.querySelector<HTMLElement>(".tool-group__scroll")!
    expect(historyGroup).not.toBeNull()
    expect(historicalViewport).not.toBeNull()
    let historyLayoutReads = 0
    Object.defineProperty(historicalViewport, "scrollHeight", { configurable: true,
      get() { historyLayoutReads++; return 350 } })
    Object.defineProperty(historicalViewport, "clientHeight", { configurable: true, value: 120 })

    await act(async () => { activity.set("Đang dùng công cụ") })
    expect(host.querySelector(".activity-row")).toBeNull()
    expect(historyLayoutReads).toBe(0)

    // Adding a tool to the live run must only update that run. Old groups retain
    // their DOM and their scroll follower without another forced layout read.
    await act(async () => { buffer.append([tool("active-tool-2", "second")]) })
    expect(host.querySelector('[data-row-id="history-tool"]')).toBe(historyGroup)
    expect(host.querySelectorAll(".tool-group")).toHaveLength(2)
    // A genuine viewport resize may require one old-layout measurement.
    // Removed status updates and later streaming must not add further reads.
    const readsAfterRealAppend = historyLayoutReads
    expect(readsAfterRealAppend).toBeLessThanOrEqual(1)

    // Native streaming emits row replacements: the historical group remains
    // unchanged across the requestAnimationFrame-coalesced content update.
    await act(async () => {
      buffer.update("active-tool-2", tool("active-tool-2", "streaming change"))
      await Bun.sleep(25)
    })
    expect(host.querySelector('[data-row-id="history-tool"]')).toBe(historyGroup)
    const readsAfterNativeUpdate = historyLayoutReads
    expect(readsAfterNativeUpdate - readsAfterRealAppend).toBeLessThanOrEqual(1)
    expect(host.querySelector(".activity-row")).toBeNull()

    // Repeated full backend snapshots must be treated as input to the UI-owned
    // incremental render buffer; no wholesale clear, historical layout, or DOM remount.
    let notifications = 0
    const unsubscribe = buffer.subscribe(() => { notifications++ })
    const full = () => buffer.snapshot().map(row => structuredClone(row))
    await act(async () => {
      for (let i = 0; i < 30; i++) buffer.reconcileSnapshot(full())
    })
    expect(notifications).toBe(0)
    expect(host.querySelector('[data-row-id="history-tool"]')).toBe(historyGroup)
    expect(historyLayoutReads).toBe(readsAfterNativeUpdate)
    await act(async () => {
      buffer.reconcileSnapshot(full().map(row => row.id === "active-tool-2"
        ? tool("active-tool-2", "next streaming chunk") : row))
      await Bun.sleep(25)
    })
    expect(notifications).toBe(1)
    expect(host.querySelector('[data-row-id="history-tool"]')).toBe(historyGroup)
    expect(historyLayoutReads - readsAfterNativeUpdate).toBeLessThanOrEqual(1)
    unsubscribe()
  } finally {
    await act(async () => { root.unmount() })
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    await window.happyDOM.close()
  }
})
