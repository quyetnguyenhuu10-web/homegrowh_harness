import { Icon } from "../icons.js"
// oxlint-disable-next-line import/no-unassigned-import -- component-owned stylesheet
import "./todo_progress.css"

export type TodoProgressTask = {
  id: string
  title: string
  detail?: string
  status: "completed" | "in_progress" | "pending"
}

export type TodoProgressPanelProps = {
  tasks: readonly TodoProgressTask[]
  collapsed?: boolean
  onToggleCollapsed?: () => void
  onAdvance?: () => void
  onReset?: () => void
}

/** Presentation only. The caller owns task truth, mutations, and lifecycle. */
export function TodoProgressPanel({
  tasks, collapsed = false, onToggleCollapsed, onAdvance, onReset,
}: TodoProgressPanelProps) {
  const completed = tasks.filter(task => task.status === "completed").length
  const progress = tasks.length === 0 ? 0 : Math.round(completed / tasks.length * 100)
  const active = tasks.find(task => task.status === "in_progress")
  return <section className="todo-progress" aria-label="Todo Progress" data-collapsed={collapsed}>
    <header className="todo-progress__header">
      <span className="todo-progress__symbol"><Icon name="list-todo" size={19}/></span>
      <div className="todo-progress__identity">
        <h2>Todo Progress</h2>
        <span className="todo-progress__hint">
          {active ? "Đang thực hiện kế hoạch" : completed === tasks.length && tasks.length > 0
            ? "Đã hoàn thành kế hoạch" : "Danh sách công việc"}
        </span>
      </div>
      <span className="todo-progress__count" aria-label={`${completed} trên ${tasks.length} hoàn thành`}>
        {completed}/{tasks.length}
      </span>
      {onToggleCollapsed && <button type="button" className="todo-progress__collapse"
        onClick={onToggleCollapsed} aria-label={collapsed ? "Mở rộng Todo Progress" : "Thu gọn Todo Progress"}
        aria-expanded={!collapsed}>
        <span aria-hidden="true">{collapsed ? "+" : "−"}</span>
      </button>}
    </header>
    <div className="todo-progress__meter" role="progressbar" aria-label="Tiến độ công việc"
      aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress}>
      <div className="todo-progress__fill" style={{ width: `${progress}%` }}/>
    </div>
    {!collapsed && <>
      <ol className="todo-progress__tasks">
        {tasks.map(task => <li key={task.id} className="todo-progress__task"
          data-task-status={task.status}>
          <span className="todo-progress__state" aria-hidden="true">
            {task.status === "completed" ? <Icon name="check" size={13}/> : null}
          </span>
          <div className="todo-progress__task-text">
            <span className="todo-progress__task-title">{task.title}</span>
            {task.detail && <span className="todo-progress__task-detail">{task.detail}</span>}
          </div>
          {task.status === "in_progress" && <span className="todo-progress__working">Đang làm</span>}
        </li>)}
        {tasks.length === 0 && <li className="todo-progress__empty">Chưa có công việc</li>}
      </ol>
      {(onAdvance || onReset) && <footer className="todo-progress__footer">
        <span>Demo · Không kết nối Session</span>
        <div className="todo-progress__actions">
          {onReset && <button type="button" className="todo-progress__reset" onClick={onReset}>Đặt lại</button>}
          {onAdvance && <button type="button" className="todo-progress__next"
            disabled={completed === tasks.length} onClick={onAdvance}>
            {completed === tasks.length ? "Đã xong" : "Bước tiếp →"}
          </button>}
        </div>
      </footer>}
    </>}
  </section>
}
