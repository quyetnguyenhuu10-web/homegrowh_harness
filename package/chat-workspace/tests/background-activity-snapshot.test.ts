import { expect, test } from "bun:test"
import { createConversationActivityState } from "@hh/chat-presentation-core"
import { applyActivitySnapshot } from "../src/ui/activity_snapshot.shared_leaf.js"
import { error, object } from "@hh/desktop-protocol"
import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { Window } from "../../../host/desktop/node_modules/happy-dom/lib/index.js"
import { ConversationNavigation } from "@hh/chat-ui-react/navigation"
import { createConversationNavigationState } from "@hh/chat-ui-react/navigation/state"

test("a sidebar Session can finish while another chat is selected without opening it to clear the spinner", () => {
  // Primary navigation and sidebar have separate React/Activity states.
  const primary = createConversationActivityState()
  const sidebar = createConversationActivityState()
  const started = { conversationId: "sidebar-chat", sendId: "sidebar-send",
    status: "running" as const, startedAtMs: 10, prompt: "Tool agent" }
  primary.observe(started)
  sidebar.observe(started)
  expect(primary.isBusy("sidebar-chat")).toBe(true)

  // Sidebar receives the native completion, primary misses the SSE event.
  sidebar.observe({ ...started, status: "completed" })
  expect(primary.isRunning("sidebar-chat")).toBe(true)

  // Host snapshot repairs the primary navigation without selecting the chat.
  const delivered: string[] = []
  applyActivitySnapshot([{ ...started, status: "completed" }], receipt => {
    primary.observe(receipt)
    delivered.push(receipt.sendId)
  }, { error, object })
  expect(delivered).toEqual(["sidebar-send"])
  expect(primary.isBusy("sidebar-chat")).toBe(false)
  expect(sidebar.isBusy("sidebar-chat")).toBe(false)
  // A delayed SSE start or duplicate terminal receipt must not revive it.
  primary.observe(started)
  expect(primary.isBusy("sidebar-chat")).toBe(false)
})

test("activity snapshot validation is atomic and preserves valid running receipts", () => {
  const received: unknown[] = []
  expect(() => applyActivitySnapshot([
    { conversationId: "first", sendId: "one", status: "running" },
    { conversationId: "second", sendId: "two", status: "invalid" },
  ], activity => received.push(activity), { error, object })).toThrow()
  expect(received).toEqual([])
  applyActivitySnapshot([{ conversationId: "first", sendId: "one", status: "running" },
    { conversationId: "second", sendId: "two", status: "failed" }],
    activity => received.push(activity), { error, object })
  expect(received).toHaveLength(2)
})

test("navigation spinner disappears for a sidebar chat without clicking or changing primary selection", async () => {
  const win = new Window()
  const names = ["window", "document", "navigator", "Node", "Element", "HTMLElement",
    "getComputedStyle", "IS_REACT_ACT_ENVIRONMENT"]
  const previous = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const name of names) Object.defineProperty(globalThis, name, { configurable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : name === "window" ? win
      : name === "getComputedStyle" ? win.getComputedStyle.bind(win) : win[name as keyof Window] })
  const element = document.createElement("div")
  document.body.append(element)
  const root = createRoot(element)
  const navigation = createConversationNavigationState("primary", null)
  const activity = createConversationActivityState()
  const started = { conversationId: "sidebar-chat", sendId: "sidebar-send", status: "running" as const }
  activity.observe(started)
  try {
    await act(async () => root.render(createElement(ConversationNavigation, {
      state: navigation, activity,
      items: [{ kind: "conversation", id: "primary", title: "Primary" },
        { kind: "conversation", id: "sidebar-chat", title: "Sidebar target" }],
      requestBuffer: { push() {} },
    })))
    expect(element.querySelectorAll(".left-panel__activity-spinner")).toHaveLength(1)
    await act(async () => applyActivitySnapshot([
      { ...started, status: "completed" },
    ], receipt => activity.observe(receipt), { error, object }))
    expect(element.querySelectorAll(".left-panel__activity-spinner")).toHaveLength(0)
    expect(navigation.snapshot().conversationId).toBe("primary")
  } finally {
    await act(async () => root.unmount())
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
    await win.happyDOM.close()
  }
})
