import { selectionCore } from '../../../workspace-frontend/src/ui/presentation.public.js'
import { expect, test } from "bun:test"
import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { Window } from "happy-dom"
import { ChatContainer, createConversationNavigationState } from "@hh/chat-ui-react"
import { ChatComposer } from "@hh/chat-ui-react/composer"
import { createChatRenderBuffer } from "../../../workspace-frontend/src/ui/presentation.public.js"
import { ConversationSplitLayout } from "@hh/chat-ui-react/navigation/layout"

test("SDK gets Host layout and Overview only through caller callbacks and disposes the mount", async () => {
  const win = new Window()
  const names = ["window", "document", "navigator", "Node", "Element", "HTMLElement", "ResizeObserver", "MutationObserver", "requestAnimationFrame", "cancelAnimationFrame", "getComputedStyle", "IS_REACT_ACT_ENVIRONMENT"]
  const previous = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const name of names) Object.defineProperty(globalThis, name, { configurable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : name === "window" ? win
      : ["getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"].includes(name)
        ? (win[name as "getComputedStyle"] as Function).bind(win) : win[name as keyof Window] })
  const element = win.document.createElement("div")
  win.document.body.append(element)
  const root = createRoot(element as unknown as HTMLElement)
  let mounted = 0, disposed = 0
  const layouts: unknown[] = []
  try {
    expect("desktopNative" in win).toBe(false)
    await act(async () => root.render(createElement(ConversationSplitLayout, {
      navigation: { items: [], state: createConversationNavigationState(), requestBuffer: { push() {} } },
      rightPanel: { loading: true }, extensionRailOpen: true,
      onLayoutStateChange: state => { layouts.push(state) },
      children: createElement(ChatContainer, { selectionCore, composerComponent: ChatComposer,
        renderBuffer: createChatRenderBuffer(), inputBuffer: { push() {} }, hostOverviewAnchor: true,
        mountOverviewAction(slotId) {
          expect(win.document.getElementById(slotId)).not.toBeNull()
          mounted++
          return () => { disposed++ }
        },
      }),
    })))
    expect(layouts).toEqual([{ panel: "loading", rail: true }])
    expect(mounted).toBe(1)
    await act(async () => root.unmount())
    expect(disposed).toBe(1)
  } finally {
    if (element.isConnected) element.remove()
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
    await win.happyDOM.abort()
  }
})

