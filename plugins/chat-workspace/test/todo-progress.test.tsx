import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { renderToStaticMarkup } from "react-dom/server"
import { TodoProgressPanel, type TodoProgressTask } from "../../../package/chat-ui-react/src/presentation/todo_progress/todo_progress.public.js"

const tasks: readonly TodoProgressTask[] = [
  { id: "done", title: "Đã hoàn thành", status: "completed" },
  { id: "running", title: "Đang thực hiện", detail: "Bước hiện tại", status: "in_progress" },
  { id: "pending", title: "Đang chờ", status: "pending" },
]

test("Todo Progress reports the exact completed count and marks every task independently", () => {
  const html = renderToStaticMarkup(<TodoProgressPanel tasks={tasks}/>)
  expect(html).toContain("Todo Progress")
  expect(html).toContain('aria-valuenow="33"')
  expect(html).toContain('aria-label="1 trên 3 hoàn thành"')
  expect(html).toContain('data-task-status="completed"')
  expect(html).toContain('data-task-status="in_progress"')
  expect(html).toContain('data-task-status="pending"')
  expect(html).toContain("Bước hiện tại")
  expect(html).not.toContain("Bước tiếp →")
})

test("collapsed Todo Progress hides task details without changing the progress summary", () => {
  const html = renderToStaticMarkup(<TodoProgressPanel tasks={tasks} collapsed onToggleCollapsed={() => {}}/>)
  expect(html).toContain('data-collapsed="true"')
  expect(html).toContain('aria-valuenow="33"')
  expect(html).toContain('aria-label="Mở rộng Todo Progress"')
  expect(html).not.toContain("Bước hiện tại")
})

test("Todo Progress handles empty and fully completed lists", () => {
  const empty = renderToStaticMarkup(<TodoProgressPanel tasks={[]}/>)
  expect(empty).toContain('aria-valuenow="0"')
  expect(empty).toContain("Chưa có công việc")
  const done = renderToStaticMarkup(<TodoProgressPanel
    tasks={[{ id: "a", title: "Tác vụ", status: "completed" }]}
    onAdvance={() => {}}/>)
  expect(done).toContain('aria-valuenow="100"')
  expect(done).toContain("Đã hoàn thành kế hoạch")
  expect(done).toContain('disabled=""')
})

test("Todo demo uses real ChatContainer and tool rows, not the legacy standalone preview", () => {
  const demo = readFileSync(resolve(import.meta.dir, "../demo/main.tsx"), "utf8")
  const production = readFileSync(resolve(import.meta.dir, "../../../package/chat-workspace/src/ui/runtime.public.tsx"), "utf8")
  const barrel = readFileSync(resolve(import.meta.dir, "../../../package/chat-ui-react/src/presentation/index.ts"), "utf8")
  expect(demo).toContain('current === "todo-progress"')
  expect(demo).toContain("todoPreviewRows(todoDemoTasks)")
  expect(demo).toContain('name: "todowrite"')
  expect(demo).toContain('<ChatContainer selectionCore={selectionCore} key={current ?? "new"}')
  expect(demo).toContain("pendingWorkspaceAccess=")
  expect(demo).toContain("onWorkspaceAccessDecision=")
  expect(demo).not.toContain("<TodoProgressPanel")
  expect(production).not.toContain("todo_progress")
  expect(barrel).not.toContain("todo_progress")
})
