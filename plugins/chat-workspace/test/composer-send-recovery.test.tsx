import { selectionCore } from '../../../package/chat-workspace/src/ui/presentation.public.js'
import { expect, test } from "bun:test"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { Window } from "happy-dom"
import { ChatComposer } from "../../../package/chat-ui-react/src/presentation/chat_container/composer.public.js"
import type { ChatInput } from "../../../package/chat-ui-react/src/presentation/chat_container/types.js"

test("failed native Send restores original text, already-uploaded images and MCP labels; next Send reuses the image ID", async () => {
  const win = new Window()
  const names = ["window", "document", "navigator", "Node", "Element", "HTMLElement",
    "getComputedStyle", "IS_REACT_ACT_ENVIRONMENT"]
  const previous = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const name of names) Object.defineProperty(globalThis, name, {
    configurable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true
      : name === "window" ? win : name === "getComputedStyle" ? win.getComputedStyle.bind(win)
        : win[name as keyof Window],
  })
  const host = win.document.createElement("div")
  win.document.body.append(host)
  const root = createRoot(host as unknown as HTMLElement)
  const images = [{ id: "a".repeat(64), mime: "image/png" as const, size: 34 }]
  const recorded: ChatInput[] = []
  const props = {
    composerItems: [],
    pinToBottom() {},
    imageUrl: (id: string) => "/image/" + id,
    inputBuffer: { push(input: ChatInput) { recorded.push(input); return true } },
    recoveredSend: { revision: 1, input: {
      id: "old-failed", conversationId: "repo-a", text: "Restore this",
      images, mcpMentions: [{ serverId: "tools", name: "Tools" }],
    } },
  }
  try {
    await act(async () => { root.render(<ChatComposer selectionCore={selectionCore} {...props}/>) })
    const textarea = host.querySelector<HTMLTextAreaElement>("textarea")!
    expect(textarea.value).toBe("Restore this \u00a0Tools\u00a0")
    expect(host.querySelectorAll(".chat-composer__image")).toHaveLength(1)
    expect(host.querySelector("img")?.getAttribute("src")).toBe("/image/" + images[0]!.id)
    expect(host.textContent).toContain("Tools")
    await act(async () => { host.querySelector<HTMLButtonElement>(".chat-composer__send")!.click() })
    expect(recorded).toHaveLength(1)
    expect(recorded[0]).toMatchObject({ text: "Restore this Tools", images, mcpMentions: [{ serverId: "tools", name: "Tools" }] })
    expect(textarea.value).toBe("")
    expect(host.querySelectorAll(".chat-composer__image")).toHaveLength(0)
  } finally {
    await act(async () => { root.unmount() })
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
    await win.happyDOM.close()
  }
})

test("Send commits its existing spinner synchronously before invoking the owner", async () => {
  const win = new Window()
  const names = ["window", "document", "navigator", "Node", "Element", "HTMLElement",
    "getComputedStyle", "IS_REACT_ACT_ENVIRONMENT"]
  const previous = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const name of names) Object.defineProperty(globalThis, name, {
    configurable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true
      : name === "window" ? win : name === "getComputedStyle" ? win.getComputedStyle.bind(win)
        : win[name as keyof Window],
  })
  const host = win.document.createElement("div")
  win.document.body.append(host)
  const root = createRoot(host as unknown as HTMLElement)
  let resolveSend: (accepted: boolean) => void = () => {}
  const request = new Promise<boolean>(resolve => { resolveSend = resolve })
  let spinnerAtDispatch = false
  const props = {
    composerItems: [],
    pinToBottom() {},
    inputBuffer: { push(_input: ChatInput, prepared?: () => void) {
      spinnerAtDispatch = !!host.querySelector(".chat-composer__send-spinner")
      prepared?.()
      return request
    } },
    recoveredSend: { revision: 1, input: {
      id: "ready-to-send", conversationId: "repo-a", text: "Sẵn sàng gửi",
    } },
  }
  try {
    await act(async () => { root.render(<ChatComposer selectionCore={selectionCore} {...props}/>) })
    expect(host.querySelector(".chat-composer__send-spinner")).toBeNull()
    await act(async () => { host.querySelector<HTMLButtonElement>(".chat-composer__send")!.click() })
    expect(spinnerAtDispatch).toBe(true)
    expect(host.querySelector(".chat-composer__send-spinner")).not.toBeNull()
    expect(host.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("")
    expect(host.querySelector<HTMLButtonElement>(".chat-composer__send")?.disabled).toBe(true)
    await act(async () => { resolveSend(true); await request })
    expect(host.querySelector(".chat-composer__send-spinner")).toBeNull()
  } finally {
    await act(async () => { root.unmount() })
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
    await win.happyDOM.close()
  }
})

test("SDK forwards original failed Send cause for the caller's canonical HHError normalization", async () => {
  const win = new Window()
  const names = ["window", "document", "navigator", "Node", "Element", "HTMLElement",
    "getComputedStyle", "IS_REACT_ACT_ENVIRONMENT"]
  const previous = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const)
  for (const name of names) Object.defineProperty(globalThis, name, {
    configurable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true
      : name === "window" ? win : name === "getComputedStyle" ? win.getComputedStyle.bind(win)
        : win[name as keyof Window],
  })
  const host = win.document.createElement("div")
  win.document.body.append(host)
  const root = createRoot(host as unknown as HTMLElement)
  const failure = { source: "sessions_v2", operation: "request", type: "provider_error",
    message: "Backend rejected the request", data: [{ status: 400 }], causes: [] }
  const notices: { message: string; cause: unknown; operation: string }[] = []
  try {
    await act(async () => { root.render(<ChatComposer selectionCore={selectionCore} composerItems={[]} pinToBottom={() => {}}
      recoveredSend={{ revision: 1, input: { id: "failed", conversationId: "a", text: "retry" } }}
      inputBuffer={{ push() { throw failure } }}
      onImageError={(message, cause, operation) => notices.push({ message, cause, operation })}/>) })
    await act(async () => { host.querySelector<HTMLButtonElement>(".chat-composer__send")!.click() })
    expect(notices).toHaveLength(1)
    expect(notices[0]?.cause).toBe(failure)
    expect(notices[0]?.message).toBe(failure.message)
    expect(notices[0]?.operation).toBe("send")
    expect(host.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("retry")
  } finally {
    await act(async () => { root.unmount() })
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
    await win.happyDOM.close()
  }
})
