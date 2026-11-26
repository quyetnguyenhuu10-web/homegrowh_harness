import { selectionCore } from '../../../workspace-frontend/src/ui/presentation.public.js'
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { renderToStaticMarkup } from "react-dom/server"
import { ChatContainer } from "./support/composed_chat_container.js"
import { createChatRenderBuffer } from "../../../workspace-frontend/src/ui/presentation.public.js"
import { latestTodoTasks, TodoWritePopup } from
  "../../../package/chat-ui-react/src/presentation/tools/todo_write/todo_popup.js"
import type { ChatRenderItem, WorkspaceAccessApprovalView } from
  "../../../package/chat-ui-react/src/presentation/chat_container/types.js"

const first: ChatRenderItem = {
  id: "todo-1", type: "tool", name: "todowrite",
  payload: { success: true, todos: [
    { content: "Khởi tạo nhiệm vụ", status: "completed", priority: "high" },
    { content: "Kiểm tra popup", status: "in_progress", priority: "medium" },
    { content: "Hoàn tất", status: "pending", priority: "low" },
  ] },
}
const session = { sendId: "current-send", startedAtMs: Date.now() - 5000,
  prompt: "Kiểm thử Todo của Session hiện tại" }
const user: ChatRenderItem = { id: "current-user", inputId: session.sendId,
  type: "user", content: session.prompt }
const render = (rows: readonly ChatRenderItem[], approvals: readonly WorkspaceAccessApprovalView[] = []) =>
  renderToStaticMarkup(<ChatContainer selectionCore={selectionCore}
    renderBuffer={createChatRenderBuffer([user, ...rows])} activeSession={session} inputBuffer={{ push() {} }}
    pendingWorkspaceAccess={approvals}/>)

test("Todo tool keeps its transcript row and exposes a closed pill above composer", () => {
  const html = render([first])
  expect(html).toContain('data-row-id="todo-1"')
  expect(html).toContain("Đã cập nhật danh sách việc cần làm")
  expect(html).toContain('data-panel="todo" aria-expanded="false"')
  expect(html).toContain("Danh sách công việc")
  expect(html).not.toContain('class="todo-write-popup"')
  const popup = renderToStaticMarkup(<TodoWritePopup tasks={first.payload.todos}/>)
  expect(popup).toContain('data-tool-name="todowrite"')
  expect(popup).toContain('data-status="completed"')
  expect(popup).toContain('data-status="in_progress"')
  expect(popup).toContain('data-status="pending"')
  expect(popup.match(/<circle cx="10.5" cy="10.5" r="9.5"/g)).toHaveLength(3)
  expect(popup.match(/class="todo-write-popup__slot" aria-hidden="true"/g)).toHaveLength(3)
  expect(popup.match(/class="todo-write-popup__ring"/g)).toHaveLength(3)
  expect(popup.match(/class="todo-write-popup__tick"/g)).toHaveLength(1)
  expect(popup).not.toContain('todo-write-popup__digit')
  expect(popup).not.toContain('todo-write-popup__badge')
  expect(popup).not.toContain("dominant-baseline")
  expect(popup).toContain("Khởi tạo nhiệm vụ")
  expect(popup).toContain("Kiểm tra popup")
  expect(popup).not.toContain('todo-progress__state')
  expect(html).not.toContain('data-tool-name="RequestWorkspaceAccess"')
  expect(html.indexOf('class="composer-tool-pill"')).toBeGreaterThan(html.indexOf('class="chat-transcript-region"'))
  expect(html.indexOf('class="composer-tool-pill"')).toBeLessThan(html.indexOf('class="composer-shell chat-composer"'))
})

test("permission and Todo share one pill with independent toggles", () => {
  const approval: WorkspaceAccessApprovalView = {
    requestId: "r", sendId: "s", conversationId: "c", toolCallId: "permission-id",
    path: "D:\\another-workspace",
  }
  const pending: ChatRenderItem = {
    type: "tool", id: "access", callId: "permission-id", name: "RequestWorkspaceAccess",
    payload: { path: approval.path, status: "running" },
  }
  const html = render([first, pending], [approval])
  expect(html.match(/class="composer-tool-pill__item"/g)).toHaveLength(4)
  expect(html).toContain("Danh sách công việc")
  expect(html).toContain("Yêu cầu từ Agent")
  expect(html).not.toContain('class="workspace-access-prompt"')
  expect(html).not.toContain('class="todo-write-popup"')
})

test("Todo presenter owns latest state, accepts both tool aliases and clears with transcript", () => {
  const updated: ChatRenderItem = {
    type: "tool", id: "todo-2", name: "todo_write",
    payload: { success: true, todos: [
      { content: "Bước mới", status: "completed", priority: "high" },
    ] },
  }
  const unrelated: ChatRenderItem = { type: "reply", id: "reply", content: "xong" }
  expect(latestTodoTasks([first, unrelated, updated])).toEqual(updated.payload.todos)
  expect(latestTodoTasks([first, unrelated])).toEqual(first.payload.todos)
  expect(latestTodoTasks([unrelated])).toBeUndefined()
  const latest = renderToStaticMarkup(<TodoWritePopup tasks={latestTodoTasks([first, unrelated, updated])}/>)
  expect(latest).toContain("Bước mới")
  expect(latest).not.toContain("Kiểm tra popup")
  expect(render([unrelated])).not.toContain('class="todo-write-popup"')
  expect(render([{ ...updated, payload: { success: true, todos: [] } }])).not.toContain('class="todo-write-popup"')
  expect(renderToStaticMarkup(<TodoWritePopup tasks={[]}/>)).toBe("")
})

test("Todo popup follows buffer update and never keeps an old conversation's tasks", () => {
  const buffer = createChatRenderBuffer([user, first])
  let running = true
  const html = () => renderToStaticMarkup(<ChatContainer selectionCore={selectionCore} renderBuffer={buffer}
    inputBuffer={{ push() {} }} activeSession={running ? session : null}/>)
  expect(html()).toContain("Danh sách công việc")
  expect(buffer.update("todo-1", {
    ...first, payload: { success: true, todos: [
      { content: "Tất cả xong", status: "completed", priority: "high" },
    ] },
  })).toBe(true)
  expect(latestTodoTasks(buffer.snapshot())?.[0]?.content).toBe("Tất cả xong")
  expect(html()).toContain("Danh sách công việc")
  buffer.clear()
  running = false
  expect(html()).not.toContain('class="composer-tool-pill"')
  expect(html()).not.toContain('class="composer-session-bar"')
  expect(html()).not.toContain('class="composer-tool-tray__bar"')
})

test("Todo popup uses composer background, 21px neutral circles and a centered gray-white completion tick", () => {
  const css = readFileSync(new URL(
    "../../../package/chat-ui-react/src/presentation/tools/todo_write/todo_popup.css", import.meta.url), "utf8")
  expect(css).toContain("background: var(--md-composer)")
  expect(renderToStaticMarkup(<TodoWritePopup tasks={first.payload.todos}/>))
    .toContain('data-status="completed"')
  expect(css).not.toContain("background: #22c55e")
  expect(css).toContain("stroke: #d0d1d4")
  expect(css).toContain("stroke-linecap: round")
  expect(css).toContain("stroke-linejoin: round")
  expect(css).toContain("fill: none")
  expect(css).toContain("display: flex")
  expect(css).toContain("align-items: center")
  expect(css).toContain("justify-content: center")
  expect(css).toContain("width: 24px")
  expect(css).toContain("height: 24px")
  expect(css).toContain("width: 21px")
  expect(css).toContain("height: 21px")
  expect(css).toContain("stroke-width: 2")
  expect(css).toContain("font-size: 14px")
  expect(css).toContain("font: 14px/1.45 var(--hh-interface-font)")
  expect(css).not.toContain("todo-write-popup__digit")
  expect(css).not.toContain("10.5px/1")
  expect(css).not.toContain("translateY")
  expect(css).not.toContain("todo-progress-spin")
  expect(renderToStaticMarkup(<TodoWritePopup tasks={first.payload.todos}/>)).toContain('class="todo-write-popup__tick"')
})
