import type { SummaryPayload } from "../../tool_renderer.types.js"
import { Icon } from "../../icons.shared_leaf.js"
import { translate } from "../../../i18n/locale.shared_leaf.js"
// oxlint-disable-next-line import/no-unassigned-import -- stylesheet bundled for summary renderer
import "./styles.css"

/** One non-interactive line. Gradient is strictly restricted to the running state. */
export function summaryTool(state: SummaryPayload) {
  const running = state.status === "running" || state.status === "runing"
  const failed = state.status === "failed"
  const label = translate(running ? "tool.summary.running" : failed ? "tool.summary.failed" : "tool.summary.done")
  const title = `${label}${state.seconds === undefined ? "" : ` (${state.seconds}s)`}`

  return <section className="tool-row compaction-tool" data-status={running ? "running" : failed ? "failed" : "finish"}>
    <div className="tool-header compaction-tool__line">
      <span className="tool-indicator" data-tool-icon="layers-3"
        title={translate(running ? "tool.status.running" : failed ? "tool.status.failed" : "tool.status.done")}>
        <Icon name="layers-3" size={15}/>
      </span>
      <span className="tool-title compaction-tool__title" data-text={title}>{title}</span>
    </div>
  </section>
}
