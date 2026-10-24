import type { CancelRenderPayload } from "../../tool_renderer.types.js"
// oxlint-disable-next-line import/no-unassigned-import -- bundler includes the cancel stylesheet
import "./styles.css"

export function cancelStatusText(state: CancelRenderPayload) {
  return state.status === "running" ? "Phiên đang dừng"
    : state.status === "failed" ? "Dừng phiên thất bại" : "Phiên đã dừng"
}

/** A single row, updated in place by its owning tool handle. */
export function cancelTool(state: CancelRenderPayload) {
  return <section className="tool-row cancel-tool" data-status={state.status}>
    <div className="cancel-tool__line" role="status" aria-live="polite">
      <span className="tool-title cancel-tool__text">{cancelStatusText(state)}</span>
    </div>
  </section>
}
