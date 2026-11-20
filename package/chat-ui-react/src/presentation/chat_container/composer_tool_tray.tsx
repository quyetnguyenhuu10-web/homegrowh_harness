import { useId, useState, type ComponentType } from "react"
import { useLocale } from "../../i18n/locale.shared_leaf.js"
import type { TodoTask } from "../tool_renderer.types.js"
import type { ChatQueuedDrafts, ExtensionDeployApprovalView, TerminalUnsandboxedApprovalView, WorkspaceAccessApprovalView } from "./types.contract.js";
import { Icon } from "../icons.shared_leaf.js"
import { useTodoListVisible } from "../personalization/appearance.shared_leaf.js"
// oxlint-disable-next-line import/no-unassigned-import -- tray owns its stylesheet
import "./composer_tool_tray.css"

/** The Public Composer composes actual consent, Todo and queued-draft owners;
 * the tray controls their layout and the original local React collapse state. */
export type ComposerTrayPresenters = {
  WorkspaceAccessPrompt: ComponentType<{
    approvals: readonly WorkspaceAccessApprovalView[]
    onDecision?: (requestId: string, allow: boolean) => void
  }>
  ExtensionDeployPrompt: ComponentType<{
    approvals: readonly ExtensionDeployApprovalView[]
    onDecision?: (requestId: string, allow: boolean) => void
  }>
  TerminalUnsandboxedPrompt: ComponentType<{
    approvals: readonly TerminalUnsandboxedApprovalView[]
    onDecision?: (requestId: string, allow: boolean) => void
  }>
  TodoWritePopup: ComponentType<{ tasks?: readonly TodoTask[] }>
  ComposerDraftQueue: ComponentType<ChatQueuedDrafts>
}

/** Content-driven surfaces above Composer. No permanent pill bar or popup owner. */
export function ComposerToolTray({ approvals, onDecision, extensionApprovals = [], onExtensionDecision, terminalApprovals = [], onTerminalDecision, tasks, queuedDrafts, presenters }: {
  approvals: readonly WorkspaceAccessApprovalView[]
  onDecision?: (requestId: string, allow: boolean) => void
  extensionApprovals?: readonly ExtensionDeployApprovalView[]
  onExtensionDecision?: (requestId: string, allow: boolean) => void
  terminalApprovals?: readonly TerminalUnsandboxedApprovalView[]
  onTerminalDecision?: (requestId: string, allow: boolean) => void
  tasks?: readonly TodoTask[]
  queuedDrafts?: ChatQueuedDrafts
  presenters: ComposerTrayPresenters
}) {
  const { t } = useLocale()
  const showTodoList = useTodoListVisible()
  const { WorkspaceAccessPrompt, ExtensionDeployPrompt, TerminalUnsandboxedPrompt, TodoWritePopup, ComposerDraftQueue } = presenters
  const [queueCollapsed, setQueueCollapsed] = useState(false)
  const [todoCollapsed, setTodoCollapsed] = useState(false)
  const todoId = useId()
  const queueId = useId()
  const hasTodo = showTodoList && !!tasks?.length
  const hasApproval = approvals.length > 0
  const hasExtension = extensionApprovals.length > 0
  const hasTerminal = terminalApprovals.length > 0
  const hasQueuedDrafts = (queuedDrafts?.drafts.length ?? 0) > 0
  const hasConfirmedDrafts = (queuedDrafts?.confirmed?.length ?? 0) > 0
  const hasContent = hasTodo || hasApproval || hasExtension || hasTerminal || hasQueuedDrafts || hasConfirmedDrafts
  if (!hasContent) return null
  return <div className="composer-tool-tray" aria-label={t("tray.title")}>
    <div className="composer-tool-tray__bar">
      {hasApproval && <div className="composer-tool-tray__section" data-panel="approval">
        <WorkspaceAccessPrompt approvals={approvals} onDecision={onDecision}/>
      </div>}
      {hasExtension && <div className="composer-tool-tray__section" data-panel="extension">
        <ExtensionDeployPrompt approvals={extensionApprovals} onDecision={onExtensionDecision}/>
      </div>}
      {hasTerminal && <div className="composer-tool-tray__section" data-panel="terminal-unsandboxed">
        <TerminalUnsandboxedPrompt approvals={terminalApprovals} onDecision={onTerminalDecision}/>
      </div>}
      {hasTodo && <section className="composer-tool-tray__section composer-tool-tray__popup--todo"
        data-panel="todo" aria-label={t("tray.tasks")}>
        <button type="button" className="composer-tool-tray__queue-header"
          aria-label={todoCollapsed ? t("tray.expandTasks") : t("tray.collapseTasks")}
          aria-expanded={!todoCollapsed} aria-controls={todoId}
          onClick={() => setTodoCollapsed(value => !value)}>
          <strong className="composer-tool-tray__queue-title">{t("tray.tasks")}</strong>
          <span className="composer-tool-tray__queue-count">{tasks?.length ?? 0}</span>
          <span className="composer-tool-tray__queue-close" aria-hidden="true">
            <Icon name="down" size={15}/>
          </span>
        </button>
        {!todoCollapsed && <div className="composer-tool-tray__section-body" id={todoId}>
          <TodoWritePopup tasks={tasks}/>
        </div>}
      </section>}
      {(hasQueuedDrafts || hasConfirmedDrafts) && queuedDrafts &&
        <section className="composer-tool-tray__section composer-tool-tray__popup--queue"
          data-panel="queued-messages" aria-label={t("queue.title")}>
          <button type="button" className="composer-tool-tray__queue-header"
            aria-label={queueCollapsed ? t("queue.expand") : t("queue.collapse")}
            aria-expanded={!queueCollapsed} aria-controls={queueId}
            onClick={() => setQueueCollapsed(value => !value)}>
            <strong className="composer-tool-tray__queue-title">{t("queue.title")}</strong>
            <span className="composer-tool-tray__queue-count">{queuedDrafts.drafts.length}</span>
            <span className="composer-tool-tray__queue-description">{t("queue.confirmDuringSession")}</span>
            <span className="composer-tool-tray__queue-close" aria-hidden="true">
              <Icon name="down" size={15}/>
            </span>
          </button>
          {!queueCollapsed && <div className="composer-tool-tray__section-body" id={queueId}>
            <ComposerDraftQueue {...queuedDrafts}/>
          </div>}
        </section>}
    </div>
  </div>
}
