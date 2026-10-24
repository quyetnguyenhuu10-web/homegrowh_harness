import type { SummaryPayload } from "../../tool_renderer.types.js"
import { Icon } from "../../icons.js"
// oxlint-disable-next-line import/no-unassigned-import -- stylesheet bundled for summary renderer
import "./styles.css"

/** One non-interactive line. Gradient is strictly restricted to the running state. */
export function summaryTool(state: SummaryPayload) {
  const running = state.status === "running" || state.status === "runing"
  const label = running ? "Compressing context" : "Context compressed"
  const title = `${label}${state.seconds === undefined ? "" : ` (${state.seconds}s)`}`

  return <section className="tool-row compaction-tool" data-status={running ? "running" : "finish"}>
    <div className="tool-header compaction-tool__line">
      <span className="tool-indicator" data-tool-icon="layers-3"
        title={running ? "Running" : "Finished"}>
        <Icon name="layers-3" size={15}/>
      </span>
      <span className="tool-title compaction-tool__title" data-text={title}>{title}</span>
    </div>
  </section>
}
