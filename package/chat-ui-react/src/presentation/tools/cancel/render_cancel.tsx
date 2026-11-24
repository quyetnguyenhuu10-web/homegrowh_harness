import type { CancelRenderPayload } from "../../tool_renderer.types.js"
import { translate } from "../../../i18n/locale.shared_leaf.js"
// oxlint-disable-next-line import/no-unassigned-import -- bundler includes the cancel stylesheet
import "./styles.css"

export function cancelStatusText(state: CancelRenderPayload) {
  return translate(state.status === "running" ? "tool.cancel.running"
    : state.status === "failed" ? "tool.cancel.failed" : "tool.cancel.done")
}

/** A single row, updated in place by its owning tool handle. */
export function cancelTool(state: CancelRenderPayload, rowId?: string) {
  const branch = <section className="execute-reason-branch session-control-branch cancel-tool" data-status={state.status} data-row-id={rowId}>
    <span className="execute-reason-marker session-control-marker" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><circle cx="12" cy="12" r="9"/><rect x="9" y="9" width="6" height="6" rx="1" fill="currentColor" stroke="none"/></svg>
    </span>
    <div className="execute-reason-label session-control-label" role="status" aria-live="polite">
      <span className="cancel-tool__text">{cancelStatusText(state)}</span>
    </div>
  </section>
  return rowId === undefined ? <div className="execute-reason-run">{branch}</div> : branch
}
