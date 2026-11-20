import type { CancelRenderPayload } from "../../tool_renderer.types.js"
import { translate } from "../../../i18n/locale.shared_leaf.js"
// oxlint-disable-next-line import/no-unassigned-import -- bundler includes the cancel stylesheet
import "./styles.css"

export function cancelStatusText(state: CancelRenderPayload) {
  return translate(state.status === "running" ? "tool.cancel.running"
    : state.status === "failed" ? "tool.cancel.failed" : "tool.cancel.done")
}

/** A single row, updated in place by its owning tool handle. */
export function cancelTool(state: CancelRenderPayload) {
  return <section className="tool-row cancel-tool" data-status={state.status}>
    <div className="cancel-tool__line" role="status" aria-live="polite">
      <span className="tool-title cancel-tool__text">{cancelStatusText(state)}</span>
    </div>
  </section>
}
