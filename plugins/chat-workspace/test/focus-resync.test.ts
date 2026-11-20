import { is_hh_error, normalize_error } from "@hh/error-contract"
import { afterEach, expect, test } from "bun:test"
import { createDesktopUiState } from "../../../package/chat-workspace/src/ui/state.js"
import { createResyncController } from "../../../package/chat-client/src/resync.public.js"
import { createIndexedHistoryPaging, PAGE_SIZE } from "../../../backend/src/backend/paging.js"
import { createSessionRowRam } from "../../../backend/src/backend/session_row_ram.js"
import type { DesktopResync, ChatRenderItem } from "@hh/desktop-protocol"

const rowRams: ReturnType<typeof createSessionRowRam>[] = []
afterEach(async () => {
  await Promise.all(rowRams.splice(0).map(ram => ram.dispose()))
})

const reply = (content: string): ChatRenderItem => ({ id: "answer", type: "reply", content })
const snapshot = (rows: ChatRenderItem[], status = ""): DesktopResync => ({
  conversationId: "conversation", viewId: "view", atTail: true, rows,
  activities: [{ conversationId: "conversation", sendId: "send", status: status ? "running" : "completed" }],
  status, conversations: [{ id: "conversation", title: "Conversation", repositoryPath: "D:/test" }],
})

test("resume restores missed tokens, terminal lifecycle and optimistic Send without duplicates", () => {
  const ui = createDesktopUiState()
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
  const ui = createDesktopUiState()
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
  const ui = createDesktopUiState()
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

test("resume of an older history page keeps the cursor and scroll window intact", async () => {
  const ui = createDesktopUiState()
  const view = ui.open("conversation", "view")
  const existing = [{ id: "old", type: "reply" as const, content: "reading history" }]
  view.buffer.append(existing)
  const old = view.buffer.snapshot()[0]
  const restored: DesktopResync = { ...snapshot([reply("newer")]), atTail: false }
  ui.resync(restored)
  expect(view.buffer.snapshot()).toEqual(existing)
  expect(view.buffer.snapshot()[0]).toBe(old)

  const history = Array.from({ length: 280 }, (_, i) => ({ id: `r-${i}`, type: "reply" as const, content: `${i}` }))
  const calls: string[] = []
  const ram = createSessionRowRam({ isError: is_hh_error, normalizeError: normalize_error })
  rowRams.push(ram)
  const paging = createIndexedHistoryPaging(async (direction, anchor) => {
    calls.push(`${direction}:${anchor ?? ""}`)
    const index = anchor ? history.findIndex(row => row.id === anchor) : history.length
    const rows = direction === "latest" ? history.slice(-PAGE_SIZE) : direction === "older"
      ? history.slice(Math.max(0, index - PAGE_SIZE), index) : history.slice(index + 1, index + 1 + PAGE_SIZE)
    await ram.restoreRows("conversation", rows, direction)
    return { rows, has_older: rows[0]?.id !== "r-0", has_newer: rows.at(-1)?.id !== "r-279" }
  }, () => ram.rows("conversation"))
  await paging.open()
  await paging.page({ type: "page", direction: "older", requestId: 1 })
  const ids = paging.ids()
  await paging.sync()
  expect(paging.ids()).toEqual(ids)
  await paging.page({ type: "page", direction: "newer", requestId: 2 })
  // Both ranges now belong to the same backend RAM buffer, and Focus/Newer
  // must not need to retrieve the already materialized rows from SQLite.
  expect(calls).toEqual(["latest:", `older:r-${history.length - PAGE_SIZE}`])
})

test("focus catch-up keeps a protected delayed tool ahead of newer replies", () => {
  const ui = createDesktopUiState()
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
