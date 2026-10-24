import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { createElement } from "react"
import { createDesktopUiState } from "../../../package/chat-workspace/src/ui/state.js"
import { createResyncController } from "../../../package/chat-workspace/src/ui/resync_controller.js"
import { createErrorBanner, ErrorBanner } from "../../../package/chat-workspace/src/presentation/error_banner/banner.public.js"
import type { DesktopResync, PersistenceIssue } from "../src/protocol.js"

const failure: PersistenceIssue["failure"] = {
  source: "desktop_dispatcher", operation: "append_delivery", type: "timeout",
  message: "Events are waiting for SQLite", data: [], causes: [],
}
const warning: PersistenceIssue = { pending: 22, failure }
const snapshot = (issue: PersistenceIssue | null): DesktopResync => ({
  conversationId: "one", viewId: "view", atTail: true, rows: [], activities: [],
  status: "Đang gọi mô hình", conversations: [], persistenceIssue: issue,
})

test("SQLite warning is yellow, independent of model status, and has no user-dismiss action", () => {
  const banner = createErrorBanner()
  const html = renderToStaticMarkup(createElement(ErrorBanner, {
    banner, persistenceWarning: { pending: 22 },
  }))
  expect(html).toContain("error-banner warning persistence-warning")
  expect(html).toContain("DB chưa lưu 22 sự kiện")
  expect(html).not.toContain("Đang gọi mô hình")
  expect(html).not.toContain("Đóng thông báo")
  expect(banner.all()).toHaveLength(0) // never entered the 10-second transient stack
  expect(renderToStaticMarkup(createElement(ErrorBanner, { banner, persistenceWarning: null }))).toBe("")
  banner.dispose()
})

test("SQLite warning follows its conversation and clears only on backend recovery", () => {
  const ui = createDesktopUiState()
  ui.open("one", "view")
  ui.receive({ type: "persistence", conversationId: "one", issue: warning })
  expect(ui.persistenceIssue("one")?.pending).toBe(22)
  ui.open("two", "another")
  expect(ui.persistenceIssue("one")?.pending).toBe(22)
  ui.open("one", "view")
  expect(ui.persistenceIssue("one")?.pending).toBe(22)
  ui.receive({ type: "status", conversationId: "one", text: "Đang suy nghĩ" })
  expect(ui.persistenceIssue("one")?.pending).toBe(22)
  ui.resync(snapshot(warning))
  expect(ui.persistenceIssue("one")?.pending).toBe(22)
  ui.receive({ type: "persistence", conversationId: "one", issue: null })
  expect(ui.persistenceIssue("one")).toBeNull()
})

test("newer persistence recovery wins over a stale focus-resync snapshot", async () => {
  const ui = createDesktopUiState()
  ui.open("one", "view")
  ui.receive({ type: "persistence", conversationId: "one", issue: warning })
  let deliver!: (value: DesktopResync) => void
  const waiting = new Promise<DesktopResync>(done => { deliver = done })
  const controller = createResyncController({
    current: () => ui.current(),
    request: () => waiting,
    apply: (value, changes) => { ui.resync(value, changes) },
    receive: event => { ui.receive(event) },
    report(cause) { throw cause },
  })
  controller.resync()
  controller.receive({ type: "persistence", conversationId: "one", issue: null })
  deliver(snapshot(warning))
  await Bun.sleep(0)
  expect(ui.persistenceIssue("one")).toBeNull()
  controller.dispose()
})

test("focus resync restores warning when a persistence event was missed", () => {
  const ui = createDesktopUiState()
  ui.open("one", "view")
  expect(ui.persistenceIssue("one")).toBeNull()
  expect(ui.resync(snapshot(warning))).toBe(true)
  expect(ui.persistenceIssue("one")?.pending).toBe(22)
  expect(ui.resync(snapshot(null))).toBe(true)
  expect(ui.persistenceIssue("one")).toBeNull()
})
