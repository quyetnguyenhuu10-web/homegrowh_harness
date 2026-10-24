import { useEffect, useId, useState } from "react"
import type { TodoTask } from "../tool_renderer.types.js"
import type { ChatQueuedDrafts, ExtensionDeployApprovalView, WorkspaceAccessApprovalView } from "./types.js"
import type { ActiveConversationSession } from "../navigation/activity.public.js"
import { WorkspaceAccessPrompt } from "./workspace_access_inline.js"
import { ExtensionDeployPrompt } from "./extension_deploy_prompt.js"
import { TodoWritePopup } from "../tools/todo_write/todo_popup.js"
import { ComposerDraftQueue } from "./composer_draft_queue.js"
import { OverflowRevealText } from "./overflow_reveal_text.js"
// oxlint-disable-next-line import/no-unassigned-import -- tray owns its stylesheet
import "./composer_tool_tray.css"

/** Readable elapsed time, growing from seconds to minutes and hours. */
export function formatSessionElapsed(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds))
  const minutes = Math.floor(seconds / 60)
  const hours = Math.floor(minutes / 60)
  const remaining = String(seconds % 60).padStart(2, "0")
  return hours > 0 ? `${hours}h ${String(minutes % 60).padStart(2, "0")}p ${remaining}s`
    : minutes > 0 ? `${minutes}p ${remaining}s` : `${seconds}s`
}

/** Session-only status bar, anchored behind composer like the MintDim status bar. */
export function ComposerToolTray({ session, approvals, onDecision, extensionApprovals = [], onExtensionDecision, tasks, queuedDrafts }: {
  session: ActiveConversationSession
  approvals: readonly WorkspaceAccessApprovalView[]
  onDecision?: (requestId: string, allow: boolean) => void
  extensionApprovals?: readonly ExtensionDeployApprovalView[]
  onExtensionDecision?: (requestId: string, allow: boolean) => void
  tasks?: readonly TodoTask[]
  queuedDrafts?: ChatQueuedDrafts
}) {
  const [todoOpen, setTodoOpen] = useState(false)
  const [todoVisited, setTodoVisited] = useState(false)
  const [queueOpen, setQueueOpen] = useState(false)
  const [queueVisited, setQueueVisited] = useState(false)
  const [openedApprovalKey, setOpenedApprovalKey] = useState<string | null>(null)
  const [visitedApprovalKey, setVisitedApprovalKey] = useState<string | null>(null)
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(timer)
  }, [session.sendId, session.startedAtMs])
  const todoId = useId()
  const approvalId = useId()
  const queueId = useId()
  const hasTodo = !!tasks?.length
  const hasApproval = approvals.length + extensionApprovals.length > 0
  const hasQueuedDrafts = (queuedDrafts?.drafts.length ?? 0) > 0
  useEffect(() => {
    if (!hasQueuedDrafts) {
      setQueueOpen(false)
      setQueueVisited(false)
    }
  }, [hasQueuedDrafts])

  // A new request must not inherit the open state of a previous approval.
  const approvalKey = [...approvals, ...extensionApprovals].map(item => item.requestId).join("\u0000")
  const approvalOpen = hasApproval && openedApprovalKey === approvalKey
  const approvalVisited = hasApproval && visitedApprovalKey === approvalKey
  return <div className="composer-tool-tray" aria-label="Trạng thái phiên đang chạy"
    data-session-send-id={session.sendId}>
    {approvalVisited && <div className="composer-tool-tray__popup" id={approvalId}
      data-open={approvalOpen} aria-hidden={!approvalOpen} inert={!approvalOpen}>
      <div className="composer-tool-tray__popup-content">
        <WorkspaceAccessPrompt approvals={approvals} onDecision={onDecision}/>
        <ExtensionDeployPrompt approvals={extensionApprovals} onDecision={onExtensionDecision}/>
      </div>
    </div>}
    {hasTodo && todoVisited && <div className="composer-tool-tray__popup" id={todoId}
      data-open={todoOpen} aria-hidden={!todoOpen} inert={!todoOpen}>
      <div className="composer-tool-tray__popup-content">
        <TodoWritePopup tasks={tasks}/>
      </div>
    </div>}
    {hasQueuedDrafts && queuedDrafts && queueVisited && <div className="composer-tool-tray__popup composer-tool-tray__popup--queue"
      id={queueId} role="dialog" aria-label="Tin nhắn chờ"
      data-open={queueOpen} aria-hidden={!queueOpen} inert={!queueOpen}>
      <div className="composer-tool-tray__popup-content">
        <ComposerDraftQueue {...queuedDrafts}/>
      </div>
    </div>}
    <div className="composer-session-bar" role="status">
      <div className="composer-session-bar__headline">
        <span>Đang làm việc trong</span>
        <time className="composer-session-bar__elapsed">
          {formatSessionElapsed((now - session.startedAtMs) / 1000)}
        </time>
      </div>
      <OverflowRevealText text={session.prompt} title={session.prompt}
        className="composer-session-bar__prompt"/>
      {(hasTodo || hasApproval || hasQueuedDrafts) && <div className="composer-tool-pill" role="group" aria-label="Bảng công cụ">
        {hasTodo && <button type="button" className="composer-tool-pill__item"
          data-panel="todo" aria-expanded={todoOpen}
          aria-controls={todoOpen ? todoId : undefined}
          onClick={() => { setTodoVisited(true); setTodoOpen(value => !value) }}>
          <OverflowRevealText text="Danh sách công việc" className="composer-tool-pill__label"/>
          <span className="composer-tool-pill__notice" aria-hidden="true"/>
        </button>}
        {hasApproval && <button type="button" className="composer-tool-pill__item"
          data-panel="approval" aria-expanded={approvalOpen}
          aria-controls={approvalOpen ? approvalId : undefined}
          onClick={() => {
            setVisitedApprovalKey(approvalKey)
            setOpenedApprovalKey(value => value === approvalKey ? null : approvalKey)
          }}>
          <OverflowRevealText text="Yêu cầu phê duyệt từ Agent" className="composer-tool-pill__label"/>
          <span className="composer-tool-pill__notice" aria-hidden="true"/>
        </button>}
        {hasQueuedDrafts && <button type="button" className="composer-tool-pill__item"
          data-panel="queued-messages" aria-haspopup="dialog"
          aria-expanded={queueOpen} aria-controls={queueOpen ? queueId : undefined}
          onClick={() => { setQueueVisited(true); setQueueOpen(value => !value) }}>
          <OverflowRevealText text="Tin nhắn chờ" className="composer-tool-pill__label"/>
          <span className="composer-tool-pill__notice" aria-hidden="true"/>
        </button>}
      </div>}
    </div>
  </div>
}
