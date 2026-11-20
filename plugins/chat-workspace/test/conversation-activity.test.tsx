import { createChatSendOwner } from "../../../package/chat-client/src/send.public.js"
import { error as desktopError } from "@hh/desktop-protocol"
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { createElement } from "react"
import { createUiSendOwner } from "../../../package/chat-workspace/src/ui/send_owner.js"
import { renderToStaticMarkup } from "react-dom/server"
import { createChatActivityBuffer } from "../../../package/chat-workspace/src/ui/presentation.js"
import { createConversationActivityState } from "../../../package/chat-workspace/src/ui/presentation.js"
import { createConversationNavigationState } from "../../../package/chat-ui-react/src/presentation/navigation/state.public.js"
import { ConversationNavigation } from "../../../package/chat-ui-react/src/presentation/navigation/navigation.public.js"

test("conversation spinner is independent of selection and late starts cannot resurrect finished sends", () => {
  const activity = createConversationActivityState()
  activity.observe({ conversationId: "a", sendId: "a1", status: "running" })
  activity.observe({ conversationId: "b", sendId: "b1", status: "running" })
  const state = createConversationNavigationState("b", null)
  const render = () => renderToStaticMarkup(createElement(ConversationNavigation, { activity, state,
    items: [{ kind: "conversation", id: "a", title: "Alpha" }, { kind: "conversation", id: "b", title: "Beta" }],
    requestBuffer: { push() {} } }))
  expect((render().match(/aria-label="Đang hoạt động"/g) ?? [])).toHaveLength(2)
  activity.observe({ conversationId: "a", sendId: "a1", status: "failed" })
  activity.observe({ conversationId: "a", sendId: "a1", status: "running" })
  expect(activity.isRunning("a")).toBe(false)
  expect(activity.isRunning("b")).toBe(true)
  expect((render().match(/aria-label="Đang hoạt động"/g) ?? [])).toHaveLength(1)
  activity.observe({ conversationId: "b", sendId: "b1", status: "completed" })
  expect(render()).not.toContain('aria-label="Đang hoạt động"')
})

test("active session exposes the exact Send prompt and start time, then clears on completion", () => {
  const state = createConversationActivityState()
  const activity = { conversationId: "chat", sendId: "send-one", status: "running" as const,
    startedAtMs: 1710000000000, prompt: "Viết lại thanh trạng thái phía trên composer" }
  state.observe(activity)
  expect(state.running("chat")).toEqual({
    sendId: "send-one", startedAtMs: activity.startedAtMs, prompt: activity.prompt,
  })
  expect(state.running("other")).toBeNull()
  state.observe({ conversationId: "chat", sendId: "send-one", status: "completed" })
  expect(state.running("chat")).toBeNull()
  state.observe(activity) // A delayed running event cannot resurrect a finished session.
  expect(state.running("chat")).toBeNull()
  state.observe({ ...activity, sendId: "send-two", prompt: "Nhiệm vụ tiếp theo" })
  expect(state.running("chat")?.prompt).toBe("Nhiệm vụ tiếp theo")
  state.forget("chat")
  expect(state.running("chat")).toBeNull()
})

test("bottom status starts on local Send; running Session state still waits for Host activity", async () => {
  // Local status must not be gated by Host acknowledgement, model mapping,
  // permission locking or DB work. Only Host activity proves a running Session.
  const status = createChatActivityBuffer()
  const lifecycle = createConversationActivityState()
  status.set("Đang gọi mô hình")
  expect(status.value()).toBe("Đang gọi mô hình")
  expect(lifecycle.isRunning("a")).toBe(false)
  lifecycle.observe({ conversationId: "a", sendId: "a1", status: "running" })
  expect(lifecycle.isRunning("a")).toBe(true)
  lifecycle.observe({ conversationId: "a", sendId: "a1", status: "completed" })
  expect(lifecycle.isRunning("a")).toBe(false)

  const runtime = readFileSync(new URL("../../../package/chat-workspace/src/ui/runtime.public.tsx", import.meta.url), "utf8")
  expect(runtime).toContain("sendOwner.dispatch(input,")
  expect(runtime).toContain("ui.activity.beginPending(owner, candidate.id)")
  expect(runtime).toContain("return () => { rollbackPending(); rollbackRow() }")
  const stages: string[] = []
  let grantAccess!: () => void
  const access = new Promise<void>(done => { grantAccess = done })
  const owner = createUiSendOwner({ getItem: () => null,
    setItem: () => { stages.push("persist") } }, () => {} ,desktopError, createChatSendOwner)
  const pending = owner.dispatch({ type: "send", id: "a2", conversationId: "a",
    text: "Task", items: {} }, {
    current: () => ({ owner: "a", viewId: "view" }),
    running: id => lifecycle.running(id), isRunning: id => lifecycle.isRunning(id),
    optimistic: () => { stages.push("optimistic"); return () => {} },
    optimisticCancel: () => () => {},
    request: async request => {
      stages.push(request.method)
      return request.method === "send" ? { accepted: true, sendId: "a2" } : true
    },
    waitAccess: () => access,
    status: text => { stages.push("status"); status.set(text) },
    clearStatus: () => {}, onNewSend: () => {}, report: cause => { throw cause },
  })
  expect(stages).toEqual(["persist", "status", "optimistic"])
  expect(status.value()).toBe("Đang gọi mô hình")
  expect(lifecycle.isRunning("a")).toBe(false)
  grantAccess()
  for (let index = 0; index < 20 && !stages.includes("send"); index++)
    await Promise.resolve()
  expect(stages).toEqual(["persist", "status", "optimistic", "open", "send"])
  owner.terminal("a", "a2", "completed")
  expect(await pending).toBe(true)
  expect(stages).toEqual(["persist", "status", "optimistic", "open", "send", "persist"])
  expect(lifecycle.isRunning("a")).toBe(false)
})
