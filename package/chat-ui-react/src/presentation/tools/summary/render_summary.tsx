import type { SummaryPayload } from "../../tool_renderer.types.js"
import type { ToolLifecycle } from "../../chat_container/types.contract.js"
import { useEffect, useState } from "react"
import { Icon } from "../../icons.shared_leaf.js"
import { translate, useLocale } from "../../../i18n/locale.shared_leaf.js"
// oxlint-disable-next-line import/no-unassigned-import -- stylesheet bundled for summary renderer
import "./styles.css"

/** A Session status peer, with its own clock and the same marker geometry
 * as Cancel/Retry. No child tool scroller, statistics or disclosure. */
function SummaryIndicator({ state, rowId, lifecycle }: {
  state: SummaryPayload; rowId: string; lifecycle?: ToolLifecycle
}) {
  useLocale()
  const status = lifecycle?.status ?? state.status
  const running = status === "running" || status === "runing"
  const failed = status === "failed"
  const start = lifecycle?.startedAtMs ?? ("startedAtMs" in state ? state.startedAtMs : undefined)
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!running || start === undefined) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(timer)
  }, [running, start])
  const end = running ? now : lifecycle?.finishedAtMs
  const seconds = start !== undefined && end !== undefined
    ? Math.max(0, Math.floor((end - start) / 1000)) : state.seconds
  const label = translate(running ? "tool.summary.running" : failed ? "tool.summary.failed" : "tool.summary.done")
  const title = `${label}${seconds === undefined ? "" : ` (${seconds}s)`}`
  return <section className="execute-reason-branch session-control-branch compaction-tool" data-status={running ? "running" : failed ? "failed" : "finish"} data-row-id={rowId}>
    <span className="execute-reason-marker session-control-marker" data-tool-icon="layers-3" aria-hidden="true">
      <Icon name="layers-3" size={18}/>
    </span>
    <div className="execute-reason-label session-control-label" role="status" aria-live="polite">
      <span className="compaction-tool__title" data-text={title}>{title}</span>
    </div>
  </section>
}

/** Keep the standalone renderer contract; transcript uses the status peer. */
export function summaryTool(state: SummaryPayload, rowId?: string, lifecycle?: ToolLifecycle) {
  if (rowId !== undefined) return <SummaryIndicator state={state} rowId={rowId} lifecycle={lifecycle}/>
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
