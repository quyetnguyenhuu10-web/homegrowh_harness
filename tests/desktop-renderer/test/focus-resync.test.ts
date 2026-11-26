import { expect, test } from "bun:test"
import { createDesktopUiState } from "../../../workspace-frontend/src/ui/state.public.js"
import { error, isRenderItem } from "@hh/desktop-protocol"
import { createResyncController } from "../../../package/chat-client/src/resync.public.js"
import type { DesktopResync, ChatRenderItem } from "@hh/desktop-protocol"

const createState = () => createDesktopUiState({ error, isRenderItem })


const reply = (content: string): ChatRenderItem => ({ id: "answer", type: "reply", content })
const snapshot = (rows: ChatRenderItem[], status = ""): DesktopResync => ({
  conversationId: "conversation", viewId: "view", atTail: true, rows,
  activities: [{ conversationId: "conversation", sendId: "send", status: status ? "running" : "completed" }],
  status, conversations: [{ id: "conversation", title: "Conversation", repositoryPath: "D:/test" }],
})

test("resume of an older history page preserves the current UI viewport", () => {
  const ui = createState()
  const view = ui.open("conversation", "view")
  const existing = [{ id: "old", type: "reply" as const, content: "reading history" }]
  view.buffer.append(existing)
  const old = view.buffer.snapshot()[0]
  const restored: DesktopResync = { ...snapshot([reply("newer")]), atTail: false }
  ui.resync(restored)
  expect(view.buffer.snapshot()).toEqual(existing)
  expect(view.buffer.snapshot()[0]).toBe(old)
})

test("resume restores missed tokens, terminal lifecycle and optimistic Send without duplicates", () => {
  const ui = createState()
  const view = ui.open("conversation", "view")
  ui.optimistic("conversation", { id: "send", text: "hello" })
  ui.receive({ type: "activity", activity: { conversationId: "conversation", sendId: "send", status: "running" } })
  ui.receive({ type: "render", conversationId: "conversation", viewId: "view",
    change: { type: "append", items: [reply("partial")] } })
  const before = view.buffer.snapshot().find(row => row.id === "answer")
  const restored = snapshot([{ id: "send", inputId: "send", type: "user", content: "hello" }, reply("completed reply")])
  expect(ui.resync(restored)).toBe(true)
  expect(ui.activity.isRunning("conversation")).toBe(false)
  expect(view.buffer.snapshot().map(row => row.id)).toEqual(["send", "answer"])
  expect(view.buffer.snapshot().find(row => row.id === "answer")).not.toBe(before)
  expect(view.buffer.snapshot().find(row => row.id === "answer")).toMatchObject({ content: "completed reply" })
  // Repeated focus is idempotent; previously restored rows retain identity.
  const stable = view.buffer.snapshot()
  expect(ui.resync(restored)).toBe(true)
  expect(view.buffer.snapshot()[0]).toBe(stable[0])
  expect(view.buffer.snapshot()[1]).toBe(stable[1])
})

test("live SSE stays visible during catch-up and newer rows/status never regress", async () => {
  const ui = createState()
  const view = ui.open("conversation", "view")
  let complete!: (value: DesktopResync) => void
  const pending = new Promise<DesktopResync>(done => { complete = done })
  let status = ""
  const controller = createResyncController({
    current: () => ui.current(),
    request: () => pending,
    apply(value, changes) {
      ui.resync(value, changes)
      if (!changes.status) status = value.status
    },
    receive(event) {
      ui.receive(event)
      if (event.type === "status") status = event.text
    },
    report(cause) { throw cause },
  })
  controller.resync()
  controller.receive({ type: "render", conversationId: "conversation", viewId: "view",
    change: { type: "append", items: [reply("new live token")] } })
  controller.receive({ type: "status", conversationId: "conversation", text: "Đang trả lời" })
  expect(view.buffer.snapshot().find(row => row.id === "answer")).toMatchObject({ content: "new live token" })
  complete(snapshot([reply("stale DB token")]))
  await Bun.sleep(0)
  expect(view.buffer.snapshot()).toMatchObject([reply("new live token")])
  expect(status).toBe("Đang trả lời")
  controller.dispose()
})

test("outdated requests from an earlier conversation never replace a newer view", async () => {
  const ui = createState()
  ui.open("conversation", "view")
  let complete!: (value: DesktopResync) => void
  const pending = new Promise<DesktopResync>(done => { complete = done })
  let applied = 0, requests = 0
  const controller = createResyncController({
    current: () => ui.current(),
    request: () => { requests++; return pending },
    apply: () => { applied++ },
    receive: () => {},
    report(cause) { throw cause },
  })
  controller.resync()
  ui.open("other", "next")
  complete(snapshot([reply("old")]))
  await Bun.sleep(0)
  expect(applied).toBe(0)
  expect(requests).toBe(1)
  controller.dispose()
})

test("focus catch-up keeps a protected delayed tool ahead of newer replies", () => {
  const ui = createState()
  const view = ui.open("conversation", "view")
  const row = (id: string, content: string): ChatRenderItem =>
    ({ id, type: "reply", content })
  view.buffer.append([row("a", "old"), row("tool", "in-progress"), row("b", "new")])
  const remote = snapshot([row("a", "old"), row("b", "newer")])
  ui.resync(remote, { rows: new Set(["tool"]), structural: false,
    activities: new Set(), status: false, usage: false, catalog: false })
  expect(view.buffer.snapshot().map(item => item.id)).toEqual(["a", "tool", "b"])
  expect(view.buffer.snapshot().map(item => item.content)).toEqual(["old", "in-progress", "newer"])
})

test("a late focus snapshot cannot roll back a page or its authoritative edge flags", async () => {
  const ui = createState()
  const view = ui.open("conversation", "view")
  const row = (id: string): ChatRenderItem => ({ id, type: "reply", content: id })
  const tail = [row("b"), row("c")]
  view.buffer.batch([{ type: "append", items: tail }], undefined,
    { requestId: 0, hasMore: true, hasOlder: true, hasNewer: false })
  const pending: ((value: DesktopResync) => void)[] = []
  const controller = createResyncController({
    current: () => ui.current(),
    request: () => new Promise<DesktopResync>(resolve => pending.push(resolve)),
    apply: (value, changes) => { ui.resync(value, changes) },
    receive: event => ui.receive(event),
    report: cause => { throw cause },
  })
  controller.resync()
  expect(pending).toHaveLength(1)
  const finish = controller.beginPage(view)
  controller.resync()
  controller.resync()
  ui.receive({ type: "render", conversationId: view.owner, viewId: view.viewId,
    change: { type: "batch", direction: "older", mutations: [
      { type: "prepend", items: [row("a")] }, { type: "trim_end", count: 1 },
    ], response: { requestId: 1, hasMore: false, hasOlder: false, hasNewer: true } } })
  pending[0]!({ ...snapshot(tail), hasOlder: true, hasNewer: false })
  await Bun.sleep(0)
  expect(view.buffer.snapshot().map(item => item.id)).toEqual(["a", "b"])
  expect(view.buffer.historyEdges()).toEqual({ hasOlder: false, hasNewer: true })
  expect(pending).toHaveLength(1)
  finish()
  finish()
  expect(pending).toHaveLength(2)
  pending[1]!({ ...snapshot([]), atTail: false, hasOlder: false, hasNewer: true })
  await Bun.sleep(0)
  expect(view.buffer.snapshot().map(item => item.id)).toEqual(["a", "b"])
  expect(view.buffer.historyEdges()).toEqual({ hasOlder: false, hasNewer: true })
  expect(pending).toHaveLength(2)
  controller.dispose()
})
