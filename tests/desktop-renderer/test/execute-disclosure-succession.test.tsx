import { expect, test } from "bun:test"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { Window } from "happy-dom"
import { ChatContainer } from "../../../package/chat-ui-react/src/presentation/chat_container/container.public.js"
import { createChatRenderBuffer, selectionCore } from "../../../workspace-frontend/src/ui/presentation.public.js"
import type { ChatRenderItem } from "../../../package/chat-ui-react/src/presentation/chat_container/types.contract.js"

const parent = (id: string, statusMessage: string): ChatRenderItem =>
  ({ type: "tool", id, callId: id, name: "execute_reason", payload: { statusMessage } })
const read = (id: string): ChatRenderItem =>
  ({ type: "tool", id: id + "-read", callId: id + "/child/read", name: "read", payload: { filePath: "a.ts" } })
const screenshot = (id: string): ChatRenderItem =>
  ({ type: "tool", id: id + "-screen", callId: id + "/child/screen", name: "ComputerScreenshotWindow",
    payload: { success: true, window: "test", image: null } })
const send = (id: string): ChatRenderItem =>
  ({ type: "tool", id: id + "-send", callId: id + "/child/send", name: "SendMessage",
    payload: { success: true, conversationId: "target", text: "hello" } })
const list = (id: string): ChatRenderItem =>
  ({ type: "tool", id: id + "-list", callId: id + "/child/list", name: "ListConversations",
    payload: { success: true, conversations: [] } })

test("Execute, reply and thinking collapse only unpinned statuses; live tools fade once", async () => {
  const win = new Window()
  const keys = ["window", "document", "navigator", "Node", "Element", "HTMLElement",
    "MutationObserver", "ResizeObserver", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame",
    "IS_REACT_ACT_ENVIRONMENT"] as const
  const previous = keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true,
    value: key === "IS_REACT_ACT_ENVIRONMENT" ? true : key === "window" ? win
      : key === "getComputedStyle" ? win.getComputedStyle.bind(win)
      : key === "ResizeObserver" ? class { observe() {} unobserve() {} disconnect() {} }
      : key === "requestAnimationFrame" ? (callback: FrameRequestCallback) => setTimeout(() => callback(performance.now()), 0)
      : key === "cancelAnimationFrame" ? (id: ReturnType<typeof setTimeout>) => clearTimeout(id)
      : win[key as keyof Window] })
  const host = win.document.createElement("div")
  win.document.body.append(host)
  const root = createRoot(host as unknown as HTMLElement)
  const preview: ChatRenderItem = { type: "tool", id: "a-preview", callId: "a/child/image", name: "view_image",
    payload: { requestedImages: [], images: [] } }
  const permission: ChatRenderItem = { type: "tool", id: "history-permission", callId: "history/child/permission",
    name: "SessionPermissions", payload: { success: true, result: null } }
  const buffer = createChatRenderBuffer([
    parent("history", "Inspect repository"), permission, read("history"),
    { type: "reply", id: "history-reply", content: "Repository inspected" },
    parent("history-thinking", "Inspect files"), read("history-thinking"),
    { type: "thinking", id: "history-thought", content: "Continue" },
    parent("a", "Inspect"), read("a"), preview,
  ])
  const branch = (id: string) => host.querySelector(`.execute-reason-branch[data-row-id="${id}"]`)!
  const expanded = (id: string) => branch(id).querySelector(".execute-reason-label")?.getAttribute("aria-expanded")
  const click = async (id: string, selector: string) => {
    const button = branch(id).querySelector<HTMLButtonElement>(selector)
    expect(button).not.toBeNull()
    await act(async () => { button!.click() })
  }
  const append = async (...items: ChatRenderItem[]) => {
    await act(async () => { buffer.append(items); await Bun.sleep(5) })
  }
  try {
    await act(async () => {
      root.render(<ChatContainer selectionCore={selectionCore} composerComponent={() => null}
        renderBuffer={buffer} inputBuffer={{ push() {} }} showHeader={false} streamAnimation="flowtoken-fade"/>)
    })
    expect(expanded("history")).toBe("false")
    expect(branch("history").querySelector(".execute-reason-children")?.hasAttribute("hidden")).toBe(true)
    expect(expanded("history-thinking")).toBe("false")
    expect(expanded("a")).toBe("true")
    await click("history", ".execute-reason-label")
    expect(expanded("history")).toBe("true")
    expect(branch("a").querySelector(".view-image-tool .tool-header")?.getAttribute("aria-expanded")).toBe("true")
    expect(branch("a").querySelector("[data-tool-default-collapsed]")).toBeNull()
    expect(host.querySelector("[data-tool-entering]")).toBeNull()

    await append(parent("aa", "Inspect"), read("aa"))
    expect(host.querySelectorAll(".execute-reason-branch")).toHaveLength(3)
    expect(expanded("a")).toBe("true")

    await append(parent("b", "Send"), send("b"))
    expect(expanded("a")).toBe("false")
    expect(expanded("b")).toBe("true")
    await click("a", ".execute-reason-label")
    await click("b", "[data-tool-default-collapsed]")
    expect(branch("b").querySelector("[data-tool-default-collapsed]")?.getAttribute("aria-expanded")).toBe("true")
    // A reply ends the status too, but an opened tool pins its branch.
    await append({ type: "reply", id: "reply", content: "Between executes" })
    expect(expanded("b")).toBe("true")
    await append(parent("c", "Inspect"), screenshot("c"))
    expect(expanded("a")).toBe("true") // manual reopen is not overridden again
    expect(expanded("b")).toBe("true")
    expect(expanded("c")).toBe("true")

    await click("c", "[data-tool-default-collapsed]")
    await click("c", "[data-tool-default-collapsed]")
    await append({ type: "thinking", id: "thinking-1", content: "Next step" })
    expect(expanded("c")).toBe("false")
    await append(parent("d", "Observe"), screenshot("d"))
    expect(expanded("c")).toBe("false")
    await click("d", "[data-tool-default-collapsed]")
    await append({ type: "thinking", id: "thinking-2", content: "Keep the screenshot open" })
    expect(expanded("d")).toBe("true")
    await append(parent("e", "List"), list("e"))
    expect(expanded("d")).toBe("true")
    await click("e", "[data-tool-default-collapsed]")
    await append(parent("f", "Observe"), read("f"))
    expect(expanded("e")).toBe("true")
    expect(expanded("f")).toBe("true")
    expect([...host.querySelectorAll("[data-execute-status-message]")].map(node => node.getAttribute("data-execute-status-message")))
      .toEqual(["Inspect repository", "Inspect files", "Inspect", "Send", "Inspect", "Observe", "List", "Observe"])
    expect(branch("d").querySelector("[data-tool-default-collapsed]")?.getAttribute("aria-expanded")).toBe("true")
    await append({ type: "reply", id: "reply-2", content: "Finished" })
    expect(expanded("f")).toBe("false")
    // Rust Workspace emits sendId and completed lifecycle, not activeSessionId.
    const liveRead: ChatRenderItem = { ...read("h"), sendId: "live",
      lifecycle: { status: "completed", startedAtMs: 100, finishedAtMs: 101 } }
    await append({ ...parent("g", "Batch first"), activeSessionId: "live" }, read("g"),
      { ...parent("h", "Batch next"), activeSessionId: "live" }, liveRead)
    expect(expanded("g")).toBe("false")
    expect(expanded("h")).toBe("true")
    const liveSelector = '.tool-group__content > [data-row-id="h-read"]'
    const liveNode = branch("h").querySelector(liveSelector)!
    expect(liveNode.getAttribute("data-tool-entering")).toBe("true")
    expect(liveNode.querySelector('[data-tool-sweep="active"]')).toBeNull()
    await act(async () => { buffer.update("h-read", read("h")); await Bun.sleep(5) })
    expect(branch("h").querySelector(liveSelector)).toBe(liveNode)
    expect(liveNode.getAttribute("data-tool-entering")).toBe("true")
    await act(async () => { await Bun.sleep(500) })
    expect(liveNode.hasAttribute("data-tool-entering")).toBe(false)
    await act(async () => { buffer.update("h-read", liveRead); await Bun.sleep(5) })
    expect(liveNode.hasAttribute("data-tool-entering")).toBe(false)
    await append({ type: "thinking", id: "thinking-3", content: "Next thought" })
    expect(expanded("h")).toBe("false")
    await click("h", ".execute-reason-label")
    expect(liveNode.hasAttribute("data-tool-entering")).toBe(false)
  } finally {
    await act(async () => { root.unmount() })
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
    await win.happyDOM.close()
  }
})
