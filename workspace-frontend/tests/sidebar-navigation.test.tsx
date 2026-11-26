import { expect, test } from "bun:test"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { Window } from "../../host/desktop/node_modules/happy-dom/lib/index.js"
import { ConversationNavigation } from "@hh/chat-ui-react/navigation"
import { createConversationNavigationState } from "@hh/chat-ui-react/navigation/state"
import type { ConversationNavigationRequest } from "@hh/chat-ui-react/navigation"

test("SDK sidebar action emits intent without changing the selected conversation; absent without capability", async () => {
  const win = new Window()
  const names = ["window", "document", "navigator", "Node", "Element", "HTMLElement", "getComputedStyle",
    "requestAnimationFrame", "cancelAnimationFrame", "IS_REACT_ACT_ENVIRONMENT"]
  const previous = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const name of names) Object.defineProperty(globalThis, name, { configurable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : name === "window" ? win
      : name === "getComputedStyle" ? win.getComputedStyle.bind(win)
      : name === "requestAnimationFrame" ? win.requestAnimationFrame.bind(win)
      : name === "cancelAnimationFrame" ? win.cancelAnimationFrame.bind(win) : win[name as keyof Window] })
  const element = document.createElement("div"); document.body.append(element)
  const root = createRoot(element), state = createConversationNavigationState("a", null)
  const requests: ConversationNavigationRequest[] = []
  const props = { state, items: [{ kind: "conversation" as const, id: "a", title: "Alpha" },
    { kind: "conversation" as const, id: "b", title: "Beta" }],
    requestBuffer: { push(request: ConversationNavigationRequest) { requests.push(request) } } }
  try {
    await act(async () => { root.render(<ConversationNavigation {...props}/>) })
    const openMenu = async () => { await act(async () => {
      element.querySelectorAll<HTMLButtonElement>(".left-panel__conversation-actions-button")[1]!.click()
    }) }
    await openMenu()
    expect([...document.querySelectorAll('[role="menuitem"]')].some(item => /sidebar|thanh bên/i.test(item.textContent ?? ""))).toBe(false)
    await act(async () => { root.render(<ConversationNavigation {...props} canOpenInSidebar/>) })
    const action = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
      .find(item => /sidebar|thanh bên/i.test(item.textContent ?? ""))!
    expect(action).toBeDefined()
    await act(async () => { action.click() })
    expect(requests).toEqual([{ type: "open_conversation_in_sidebar", conversationId: "b" }])
    expect(state.snapshot().conversationId).toBe("a")
  } finally {
    try { await act(async () => { root.unmount() }) }
    finally {
      for (const [name, descriptor] of previous) {
        if (descriptor) Object.defineProperty(globalThis, name, descriptor)
        else Reflect.deleteProperty(globalThis, name)
      }
      await win.happyDOM.close()
    }
  }
})
