import { test, expect } from "bun:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { FileChanges, FileUndoHistoryBody } from "../../package/chat-ui-react/src/presentation/chat_container/file_changes.js"
import { placeFileChanges } from "../../package/chat-ui-react/src/presentation/chat_container/file_change_placement.js"
import type { FileChangesRow, FileUndoResult, ChatRenderItem } from "../../package/desktop_protocol/src/protocol.public.js"

const at = Date.UTC(2026, 9, 30)
const result = (path: string, ok: boolean): FileUndoResult => ({
  path, ok, error: ok ? null : {
    source: "edit_file", operation: "replace", type: "validation_error",
    message: "old_content mismatch", data: [{ path }], causes: [],
  }, note: ok ? "none" : "old_data_not_found", replace_attempted: true, at,
})
const row = (sendId: string): FileChangesRow => ({
  id: `file-changes:conv:${sendId}`, type: "file_changes", conversationId: "conv", sendId,
  files: [
    { path: "tests/a.cpp", additions: 2, deletions: 1, edits: 1 },
    { path: "tests/b.cpp", additions: 3, deletions: 2, edits: 1 },
    { path: "tests/c.cpp", additions: 5, deletions: 0, edits: 1 },
  ],
  additions: 10, deletions: 3, undo: { status: "completed", remaining: 1,
    history: [result("tests/a.cpp", true), result("tests/a.cpp", false), result("tests/b.cpp", true)],
    attempts: [
      { id: "undo1", status: "completed", startedAt: at,
        finishedAt: at + 100, results: [result("tests/a.cpp", true), result("tests/b.cpp", true)] },
      { id: "undo2", status: "completed", startedAt: at + 200,
        finishedAt: at + 300, results: [result("tests/a.cpp", false)] },
    ],
  },
})

test("Diff icon shows + and -; Undo history is a header button, not a second standalone card", () => {
  const html = renderToStaticMarkup(createElement(FileChanges, { item: row("send1") }))
  expect(html).toContain('class="file-change-history-toggle"')
  expect(html).toContain('aria-pressed="false"')
  expect(html).toContain("M12 3v14")
  expect(html).toContain("M5 10h14")
  expect(html).toContain("M5 21h14")
  expect(html).not.toContain("M12 8v8M8 12h8")
  expect(html).not.toContain('class="file-change-history"')
  expect(html).not.toContain('class="file-change-tabs"')
  expect(html).toContain("tests/a.cpp")
})

test("File counts and header share Session edit_file semantics: +new_content, -old_content", () => {
  const item = row("counts")
  const html = renderToStaticMarkup(createElement(FileChanges, { item }))
  expect(html).toContain('class="file-change-totals"')
  expect(html).toContain('aria-label="Số dòng new_content: 10">+10</span>')
  expect(html).toContain('aria-label="Số dòng old_content: 3">-3</span>')
  expect(html).toContain('aria-label="Số dòng new_content: 2">+2</span>')
  expect(html).toContain('aria-label="Số dòng old_content: 1">-1</span>')
  expect(html).toContain('aria-label="Số dòng new_content: 5">+5</span>')
  expect(html).toContain('aria-label="Số dòng old_content: 0">-0</span>')
})

test("Header always totals per-file new/old changes rather than a stale independent summary", () => {
  const item = row("stale-summary")
  item.additions = 999
  item.deletions = 999
  const html = renderToStaticMarkup(createElement(FileChanges, { item }))
  const header = html.match(/class="file-change-totals"[^>]*>(.*?)<\/span>/)?.[1] ?? ""
  expect(header).toContain("+10")
  expect(header).not.toContain("999")
  expect(html).not.toContain("+999")
  expect(html).not.toContain("-999")
})

test("Every Send has its own diff row, placed after its own content even when a late update comes last", () => {
  const user = (id: string): ChatRenderItem => ({ id, inputId: id, type: "user", content: id })
  const reply = (id: string): ChatRenderItem => ({ id, type: "reply", content: id })
  const rows = [user("s1"), reply("reply1"), user("s2"), reply("reply2"),
    user("s3"), reply("reply3"), row("s2"), row("s1")]
  const arranged = placeFileChanges(rows)
  expect(arranged.map(item => item.id)).toEqual([
    "s1", "reply1", "file-changes:conv:s1",
    "s2", "reply2", "file-changes:conv:s2",
    "s3", "reply3",
  ])
  expect(arranged.find(item => item.id === "file-changes:conv:s1")).toBe(rows[7])
  expect(arranged.find(item => item.id === "file-changes:conv:s2")).toBe(rows[6])
  // A paged window may omit the Send's user row; do not guess a new owner.
  expect(placeFileChanges([reply("r"), row("missing"), user("s2")]).map(item => item.id))
    .toEqual(["r", "file-changes:conv:missing", "s2"])
  const page: ChatRenderItem[] = [
    { id: "s2-reply", type: "reply", content: "newer", sendId: "s2" },
    { id: "s1-reply", type: "reply", content: "older", sendId: "s1" },
    row("s1"), row("s2"),
  ]
  expect(placeFileChanges(page).map(item => item.id))
    .toEqual(["s2-reply", "file-changes:conv:s2", "s1-reply", "file-changes:conv:s1"])
})

test("file changes precede the loop's clock even with intervening user and late diff updates", () => {
  const duration: ChatRenderItem = {
    id: 'session-duration:["conv","send-A"]', type: "session_duration",
    sendId: "send-A", firstAiRowAtMs: 1000, sendStartedAtMs: 500,
    sessionEndedAtMs: 5000, finalized: true,
  }
  const root: ChatRenderItem = { id: "send-A", type: "user", inputId: "send-A",
    content: "first user", sendId: "send-A" }
  const intervention: ChatRenderItem = { id: "user-in-loop", type: "user",
    inputId: "user-in-loop", content: "intervening request", sendId: "send-A" }
  const answer: ChatRenderItem = { id: "final-answer", type: "reply",
    sendId: "send-A", content: "final reply" }
  const result = placeFileChanges([
    root, duration, intervention, answer, row("send-A"),
  ])
  expect(result.map(item => item.id)).toEqual([
    "send-A", "user-in-loop", "final-answer", "file-changes:conv:send-A", duration.id,
  ])
  const replayed = placeFileChanges(result)
  expect(replayed.map(item => item.id)).toEqual(result.map(item => item.id))
})

test("Each Undo tab contains only that attempt's actual file results and a per-file info hover panel", () => {
  const item = row("send1")
  const first = renderToStaticMarkup(createElement(FileUndoHistoryBody, {
    item, selectedAttemptId: "undo1", onSelectAttempt: () => {},
  }))
  expect(first).toContain('role="tablist"')
  expect(first).toContain("Lần 1")
  expect(first).toContain("Lần 2")
  expect(first).toContain('role="tabpanel"')
  expect(first).toContain('class="file-change-tab is-active"')
  expect(first).toContain('class="file-change-tab"')
  expect(first).toContain("tests/a.cpp")
  expect(first).toContain("tests/b.cpp")
  expect(first).not.toContain("tests/c.cpp")
  expect(first).toContain("file-change-indicator is-success")
  expect(first).not.toContain("file-change-indicator is-error")
  expect(first).toContain("file-change-popover")

  const second = renderToStaticMarkup(createElement(FileUndoHistoryBody, {
    item, selectedAttemptId: "undo2", onSelectAttempt: () => {},
  }))
  expect(second).toContain("tests/a.cpp")
  expect(second).not.toContain("tests/b.cpp")
  expect(second).toContain("file-change-indicator is-error")
  expect(second).toContain("old_content mismatch")
})

test("Undo button re-enables when any native edit failed, but not after every edit succeeded", () => {
  const failed = row("retry-send")
  failed.undo.remaining = 1
  const pending = renderToStaticMarkup(createElement(FileChanges, {
    item: failed, onUndo: async () => {},
  }))
  const undoButton = pending.match(/<button[^>]+class="file-change-undo"[^>]*>/)?.[0]
  expect(undoButton).toBeDefined()
  expect(undoButton).not.toContain("disabled")

  const complete = row("finished-send")
  complete.undo.remaining = 0
  const finished = renderToStaticMarkup(createElement(FileChanges, {
    item: complete, onUndo: async () => {},
  }))
  expect(finished.match(/<button[^>]+class="file-change-undo"[^>]*>/)?.[0])
    .toContain("disabled")
})
