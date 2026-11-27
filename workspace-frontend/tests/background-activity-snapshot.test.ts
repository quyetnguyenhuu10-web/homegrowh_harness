import { expect, test } from "bun:test"
import { createConversationActivityState } from "@hh/chat-presentation-core"
import { applyActivitySnapshot } from "@hh/chat-client/receipts"
import { error, object } from "@hh/desktop-protocol"
import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { Window } from "../../host/desktop/node_modules/happy-dom/lib/index.js"
import { ConversationNavigation } from "@hh/chat-ui-react/navigation"
import { createConversationNavigationState } from "@hh/chat-ui-react/navigation/state"
import { createConversationLifecycle } from "../src/ui/conversation_lifecycle.js"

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

test("isolated conversation activity recovers a missed terminal receipt without modifying other sends", () => {
  const activity = createConversationActivityState()
  const guest = { conversationId: "guest-chat", sendId: "guest-send",
    status: "running" as const, startedAtMs: 100, prompt: "Guest task" }
  const other = { conversationId: "other-chat", sendId: "other-send",
    status: "running" as const, startedAtMs: 200, prompt: "Other task" }
  activity.observe(guest)
  activity.observe(other)
  // The native WebContentsView did not receive the completed SSE event, but
  // the backend's bounded activity_snapshot contains that terminal receipt.
  applyActivitySnapshot([{ ...guest, status: "completed" }, other], receipt => {
    if (receipt.conversationId === guest.conversationId) activity.observe(receipt)
  }, { error, object })
  expect(activity.running(guest.conversationId)).toBeNull()
  expect(activity.isRunning(guest.conversationId)).toBe(false)
  expect(activity.running(other.conversationId)?.sendId).toBe(other.sendId)
  // A replayed start is not allowed to resurrect the already completed guest.
  activity.observe(guest)
  expect(activity.running(guest.conversationId)).toBeNull()
})

test("navigation spinner disappears for a sidebar chat without clicking or changing primary selection", async () => {
  const win = new Window()
  const names = ["window", "document", "navigator", "Node", "Element", "HTMLElement",
    "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT"]
  const previous = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const name of names) Object.defineProperty(globalThis, name, { configurable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : name === "window" ? win
      : name === "getComputedStyle" ? win.getComputedStyle.bind(win)
      : name === "requestAnimationFrame" ? win.requestAnimationFrame.bind(win)
      : name === "cancelAnimationFrame" ? win.cancelAnimationFrame.bind(win) : win[name as keyof Window] })
  const element = document.createElement("div")
  document.body.append(element)
  const root = createRoot(element)
  const navigation = createConversationNavigationState("primary", null)
  const activity = createConversationLifecycle({
    request: async () => ({ value: [], error: null }),
    sendOwner: { terminal() {}, recoverOrphans() {}, forgetConversation() {} },
    error, receive(receipt): void { activity.observe(receipt) },
    report() {}, recovered() {},
  })
  activity.reconcile([], activity.fence())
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
    await act(async () => activity.reconcile([], activity.fence()))
    expect(element.querySelectorAll(".left-panel__activity-spinner")).toHaveLength(0)
    expect(navigation.snapshot().conversationId).toBe("primary")
  } finally {
    try { await act(async () => root.unmount()) }
    finally {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else Reflect.deleteProperty(globalThis, name)
      }
      await win.happyDOM.close()
    }
  }
})
