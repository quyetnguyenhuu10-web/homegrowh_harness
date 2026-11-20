import { expect, test } from "bun:test"
import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { Window } from "../../../host/desktop/node_modules/happy-dom/lib/index.js"
import { createChatRenderBuffer } from "../../chat-presentation-core/src/index.js"
import * as composerCore from "../../composer-selection-core/src/index.js"
import { ChatContainer } from "../src/presentation/chat_container/container.public.js"
import { ConversationSplitLayout } from "../src/presentation/navigation/navigation.public.js"
import { createConversationNavigationState } from "../src/presentation/navigation/state.public.js"

test("real ChatContainer New Chat follows collapsed navigation state across Host portal", async () => {
  const win = new Window()
  const names = ["window", "document", "localStorage", "navigator", "Node", "Element", "HTMLElement",
    "getComputedStyle", "IS_REACT_ACT_ENVIRONMENT", "ResizeObserver", "IntersectionObserver",
    "requestAnimationFrame", "cancelAnimationFrame"]
  const previous = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const name of names) Object.defineProperty(globalThis, name, { configurable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : name === "window" ? win
      : name === "getComputedStyle" ? win.getComputedStyle.bind(win)
        : name === "requestAnimationFrame" ? win.requestAnimationFrame.bind(win)
        : name === "cancelAnimationFrame" ? win.cancelAnimationFrame.bind(win)
        : name === "ResizeObserver" || name === "IntersectionObserver"
          ? class { observe() {} disconnect() {} unobserve() {} } : win[name as keyof Window] })
  const slots = { rail: "test-rail", navigation: "test-nav", chat: "test-chat", application: "test-application" }
  const rootNode = document.createElement("div")
  rootNode.innerHTML = '<div id="test-topbar"></div><div id="test-rail"></div>' +
    '<div id="test-nav"></div><div id="test-chat"></div><div id="test-application"></div>'
  document.body.append(rootNode)
  const reactRoot = document.createElement("div")
  document.body.append(rootNode, reactRoot)
  const root = createRoot(reactRoot)
  const selectionCore = { ...composerCore,
    validateComposerItems: (items: Parameters<typeof composerCore.validateComposerItems>[0]) =>
      composerCore.validateComposerItems(items, { allowEmptyModels: true }) }
  let created = 0
  const states: boolean[] = []
  try {
    await act(async () => root.render(createElement(ConversationSplitLayout, {
      hostSlots: slots,
      topbarSlotId: "test-topbar",
      onWorkspaceFrameChange: state => { states.push(state.navigationOpen) },
      navigation: { state: createConversationNavigationState(), items: [], requestBuffer: { push() {} } },
      children: createElement(ChatContainer, {
        selectionCore, renderBuffer: createChatRenderBuffer(), inputBuffer: { push() {} },
        conversationId: "current-chat", conversationTitle: "Current",
        onNewConversation: () => { created++ },
      }),
    })))
    const button = document.querySelector<HTMLButtonElement>("#test-chat .chat-header__new-chat")!
    const toggle = document.querySelector<HTMLButtonElement>("#test-topbar .hh-titlebar-navigation-toggle")!
    expect(button).toBeDefined()
    expect(button.style.display).toBe("none")
    expect(states.at(-1)).toBe(true)
    await act(async () => toggle.click())
    expect(button.style.display).toBe("grid")
    expect(states.at(-1)).toBe(false)
    await act(async () => button.click())
    expect(created).toBe(1)
    await act(async () => toggle.click())
    expect(button.style.display).toBe("none")
    expect(states.at(-1)).toBe(true)
  } finally {
    await act(async () => root.unmount())
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
    await win.happyDOM.close()
  }
})
