import { createChatSendOwner } from "../../../package/chat-client/src/send.public.js"
import { error as desktopError } from "@hh/desktop-protocol"
import { expect, test } from "bun:test"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { Window } from "happy-dom"
import { createConversationActivityState } from "../../../package/chat-workspace/src/ui/presentation.js"
import { createConversationNavigationState } from "../../../package/chat-ui-react/src/presentation/navigation/state.public.js"
import { ConversationNavigation } from "../../../package/chat-ui-react/src/presentation/navigation/navigation.public.js"
import { createUiSendOwner } from "../../../package/chat-workspace/src/ui/send_owner.js"

test("sidebar shows pending Send after switching away, then hands off to late Host activity without reopening", async () => {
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
  const activity = createConversationActivityState()
  const state = createConversationNavigationState("a", null)
  const owner = createUiSendOwner({ getItem: () => null, setItem() {} }, () => {} ,desktopError, createChatSendOwner)
  let current = { owner: "a", viewId: "a-view" }
  let grantAccess!: () => void
  const access = new Promise<void>(done => { grantAccess = done })
  const requests: string[] = []
  const errors: unknown[] = []
  let submission!: boolean | Promise<boolean>
  const spinnerCount = () => host.querySelectorAll('[aria-label="Đang hoạt động"]').length
  try {
    await act(async () => { root.render(<ConversationNavigation activity={activity} state={state}
      items={[{ kind: "conversation", id: "a", title: "Alpha" }, { kind: "conversation", id: "b", title: "Beta" }]}
      requestBuffer={{ push() {} }}/>) })
    expect(spinnerCount()).toBe(0)
    await act(async () => {
      submission = owner.dispatch({ type: "send", id: "a1", conversationId: "a", text: "Task", items: {} }, {
        current: () => current,
        running: id => activity.running(id), isRunning: id => activity.isRunning(id),
        optimistic: (id, input) => activity.beginPending(id, input.id),
        optimisticCancel: () => () => {},
        request: async request => {
          requests.push(request.method)
          return request.method === "send" ? { accepted: true, sendId: "a1" } : true
        },
        waitAccess: () => access, status() {}, clearStatus() {}, onNewSend() {},
        report: cause => { errors.push(cause) },
      })
      current = { owner: "b", viewId: "b-view" }
      state.open("b", null)
    })
    expect(requests).toEqual([])
    expect(spinnerCount()).toBe(1)
    expect(activity.isRunning("a")).toBe(false)
    expect(activity.running("a")).toBeNull()
    expect(activity.isBusy("b")).toBe(false)
    await act(async () => { grantAccess(); expect(await submission).toBe(true) })
    expect(requests).toEqual(["open", "send"])
    // HTTP ACK may beat SSE; it must not clear the local spinner.
    expect(spinnerCount()).toBe(1)
    await act(async () => { activity.observe({ conversationId: "a", sendId: "a1", status: "running",
      startedAtMs: 123, prompt: "Task" }) })
    expect(spinnerCount()).toBe(1)
    expect(activity.isRunning("a")).toBe(true)
    await act(async () => {
      activity.observe({ conversationId: "a", sendId: "a1", status: "completed" })
      owner.terminal("a", "a1", "completed")
    })
    expect(spinnerCount()).toBe(0)
    expect(state.snapshot().conversationId).toBe("b")
    expect(errors).toEqual([])
  } finally {
    grantAccess()
    await act(async () => { root.unmount() })
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
    await win.happyDOM.close()
  }
})

test("failed submission rolls back only its own spinner after navigation", async () => {
  const activity = createConversationActivityState()
  const owner = createUiSendOwner({ getItem: () => null, setItem() {} }, () => {} ,desktopError, createChatSendOwner)
  let current = { owner: "a", viewId: "a-view" }
  let reject!: (cause: unknown) => void
  const access = new Promise<void>((_done, fail) => { reject = fail })
  const failure = { source: "test", operation: "access", type: "test_error", message: "Failed", data: [], causes: [] }
  const errors: unknown[] = []
  activity.beginPending("b", "b1")
  const submission = owner.dispatch({ type: "send", id: "a1", conversationId: "a", text: "Task", items: {} }, {
    current: () => current, running: id => activity.running(id), isRunning: id => activity.isRunning(id),
    optimistic: (id, input) => activity.beginPending(id, input.id), optimisticCancel: () => () => {},
    request: async () => { throw Error("must not reach HTTP") }, waitAccess: () => access,
    status() {}, clearStatus() {}, onNewSend() {}, report: cause => { errors.push(cause) },
  })
  expect(activity.isBusy("a")).toBe(true)
  current = { owner: "b", viewId: "b-view" }
  reject(failure)
  expect(await submission).toBe(false)
  expect(activity.isBusy("a")).toBe(false)
  expect(activity.isBusy("b")).toBe(true)
  expect(errors).toEqual([failure])
})

test("terminal-before-start, stale rollback and deletion cannot leave or resurrect pending spinners", () => {
  const activity = createConversationActivityState()
  let notifications = 0
  const stop = activity.subscribe(() => { notifications++ })
  const rollback = activity.beginPending("a", "a1")
  expect(notifications).toBe(1)
  activity.observe({ conversationId: "a", sendId: "a1", status: "failed" })
  activity.observe({ conversationId: "a", sendId: "a1", status: "running" })
  activity.beginPending("a", "a1")
  rollback()
  expect(activity.isBusy("a")).toBe(false)
  expect(notifications).toBe(2)
  const rollbackNext = activity.beginPending("a", "a2")
  activity.observe({ conversationId: "a", sendId: "a2", status: "running" })
  rollbackNext()
  expect(activity.isBusy("a")).toBe(true)
  activity.observe({ conversationId: "a", sendId: "a2", status: "completed" })
  expect(activity.isBusy("a")).toBe(false)
  activity.beginPending("a", "a3")
  activity.forget("a")
  expect(activity.isBusy("a")).toBe(false)
  stop()
})
