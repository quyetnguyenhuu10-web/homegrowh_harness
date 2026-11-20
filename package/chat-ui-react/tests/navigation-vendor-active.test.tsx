import { expect, test } from "bun:test"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { Window } from "../../../host/desktop/node_modules/happy-dom/lib/index.js"
import { ConversationNavigation } from "../src/presentation/navigation/navigation.public.js"
import { createConversationNavigationState } from "../src/presentation/navigation/state.public.js"

test("opening vendor conversation keeps primary navigation active, while normal chat changes it", async () => {
  const win = new Window()
  const names = ["window", "document", "navigator", "Node", "Element", "HTMLElement",
    "getComputedStyle", "IS_REACT_ACT_ENVIRONMENT", "requestAnimationFrame", "cancelAnimationFrame"]
  const previous = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const name of names) Object.defineProperty(globalThis, name, { configurable: true,
    value: name === "window" ? win : name === "IS_REACT_ACT_ENVIRONMENT" ? true
      : name === "getComputedStyle" ? win.getComputedStyle.bind(win)
      : name === "requestAnimationFrame" ? win.requestAnimationFrame.bind(win)
      : name === "cancelAnimationFrame" ? win.cancelAnimationFrame.bind(win)
      : win[name as keyof Window] })
  const container = document.createElement("div")
  document.body.append(container)
  const root = createRoot(container)
  const state = createConversationNavigationState("main", "D:/project")
  const requests: {type:string;conversationId?:string}[] = []


  try {
    await act(async () => root.render(<ConversationNavigation
      items={[{kind:"repository", path:"D:/project", name:"project", conversations:[
        {kind:"conversation", id:"main", title:"Primary chat"},
        {kind:"conversation", id:"vendor", title:"Vendor chat", opensOutsidePrimary:true},
        {kind:"conversation", id:"second", title:"Another primary chat"},
      ]}]}
      state={state} requestBuffer={{push: req => {requests.push(req)}}}/>))
    const button = (title:string) => document.querySelector<HTMLButtonElement>(
      `.left-panel__conversation[title="${title}"]`)!
    expect(button("Primary chat").classList.contains("is-active")).toBe(true)
    await act(async () => button("Vendor chat").click())
    expect(state.snapshot().conversationId).toBe("main")
    expect(requests.at(-1)?.conversationId).toBe("vendor")
    expect(button("Vendor chat").classList.contains("is-active")).toBe(false)
    expect(button("Primary chat").classList.contains("is-active")).toBe(true)
    await act(async () => button("Another primary chat").click())
    expect(state.snapshot().conversationId).toBe("second")
    expect(button("Another primary chat").classList.contains("is-active")).toBe(true)
    await act(async () => state.open("vendor", "D:/project"))
    await act(async () => {})
    expect(button("Vendor chat").classList.contains("is-active")).toBe(false)
  } finally {
    await act(async () => root.unmount())
    container.remove()
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
    await win.happyDOM.close()
  }
})

