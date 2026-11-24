import { useEffect, useId, useState } from "react"
import type { RetryRenderPayload } from "../../tool_renderer.types.js"
import { translate } from "../../../i18n/locale.shared_leaf.js"

/** The exact WifiFade.svg paths and SMIL timing. A SMIL syncbase such as
 * `id.end` must use a simple alphabetic-start XML identifier: React useId()
 * values like `_R_1_` do *not* resolve as animation event references in
 * Chromium (only the first Wi-Fi band plays). Use an alphanumeric prefix and
 * no punctuation so all three bands and the original repeat cycle advance. */
function ConnectingWifiIcon() {
  const instance = `wifi${useId().replace(/[^a-zA-Z0-9]/g, "")}`
  const low = `${instance}SVGkbUu7KtW`
  const lowFade = `${instance}SVGAiUxzdjl`
  const middle = `${instance}SVG2sZSgdIQ`
  const high = `${instance}SVGV9fG3lbe`
  return <svg className="retry-wifi-fade" width="18" height="18" viewBox="0 0 24 24"
    aria-hidden="true" focusable="false">
    <path fill="currentColor" d="M12,21L15.6,16.2C14.6,15.45 13.35,15 12,15C10.65,15 9.4,15.45 8.4,16.2L12,21" opacity="0">
      <animate id={low} fill="freeze" attributeName="opacity" begin={`0;${lowFade}.end+0.2s`} dur="0.25s" values="0;1"/>
      <animate id={lowFade} fill="freeze" attributeName="opacity" begin={`${high}.end+0.5s`} dur="0.1s" values="1;0"/>
    </path>
    <path fill="currentColor" d="M12,9C9.3,9 6.81,9.89 4.8,11.4L6.6,13.8C8.1,12.67 9.97,12 12,12C14.03,12 15.9,12.67 17.4,13.8L19.2,11.4C17.19,9.89 14.7,9 12,9Z" opacity="0">
      <animate id={middle} fill="freeze" attributeName="opacity" begin={`${low}.end`} dur="0.25s" values="0;1"/>
      <animate fill="freeze" attributeName="opacity" begin={`${high}.end+0.5s`} dur="0.1s" values="1;0"/>
    </path>
    <path fill="currentColor" d="M12,3C7.95,3 4.21,4.34 1.2,6.6L3,9C5.5,7.12 8.62,6 12,6C15.38,6 18.5,7.12 21,9L22.8,6.6C19.79,4.34 16.05,3 12,3" opacity="0">
      <animate id={high} fill="freeze" attributeName="opacity" begin={`${middle}.end`} dur="0.25s" values="0;1"/>
      <animate fill="freeze" attributeName="opacity" begin={`${high}.end+0.5s`} dur="0.1s" values="1;0"/>
    </path>
  </svg>
}

/** Native retry is a Session control, not a model tool. One row for all attempts. */
function RetryIndicator({ state, rowId }: { state: RetryRenderPayload; rowId?: string }) {
  const [nowMs, setNowMs] = useState(Date.now)
  const waiting = state.status === "running" && state.waitUntilMs !== undefined
  useEffect(() => {
    if (!waiting) return
    setNowMs(Date.now())
    const timer = setInterval(() => setNowMs(Date.now()), 250)
    return () => clearInterval(timer)
  }, [waiting, state.waitUntilMs])
  const remainingSeconds = waiting
    ? Math.max(0, Math.ceil((state.waitUntilMs! - nowMs) / 1000)) : null
  // The completed backoff and the active native retry show the same connecting
  // phase. The number of previously started attempts belongs only to backoff.
  const countingDown = remainingSeconds !== null && remainingSeconds > 0
  const title = translate(state.status === "completed" ? "tool.retry.completed"
    : state.status === "failed" ? "tool.retry.failed"
      : countingDown ? "tool.retry.running" : "tool.retry.connecting",
  { attempt: state.attempt, maximum: state.maximum })
  const indicator = <>
        {state.status === "running" ? <ConnectingWifiIcon/> : <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          {state.status === "completed" ? <>
            <path d="M2 8.8a15 15 0 0 1 20 0"/>
            <path d="M5.5 12.6a10 10 0 0 1 13 0"/>
            <path d="M9 16a5 5 0 0 1 6 0"/>
            <path d="M12 20h.01"/>
          </> : <>
            <path d="M2 8.8a15 15 0 0 1 6.5-3.6M14.2 5.2A15 15 0 0 1 22 8.8"/>
            <path d="M5.5 12.6a10 10 0 0 1 4-2.3M15.4 10.5a10 10 0 0 1 3.1 2.1"/>
            <path d="M9 16a5 5 0 0 1 5.8-.6M12 20h.01M2 2l20 20"/>
          </>}
        </svg>}
  </>
  const label = <><span>{title}</span>
        {countingDown && <>
          <span aria-hidden="true"> · </span>
          <span>{translate("tool.retry.seconds", { seconds: remainingSeconds })}</span>
        </>}
  </>
  if (rowId !== undefined) return <section className="execute-reason-branch session-control-branch retry-tool" data-status={state.status} data-row-id={rowId}>
    <span className="execute-reason-marker session-control-marker" title={translate("tool.retry.title")} aria-hidden="true">{indicator}</span>
    <div className="execute-reason-label session-control-label" role="status" aria-live="polite">{label}</div>
  </section>
  return <section className="tool-row retry-tool" data-status={state.status}>
    <div className="tool-header" role="status" aria-live="polite">
      <span className="tool-indicator" title={translate("tool.retry.title")}>{indicator}</span>
      <span className="tool-heading__primary"><span className="tool-title">{label}</span></span>
    </div>
  </section>
}

/** Keep renderTool a hook-free dispatcher: retry has its own React component clock. */
export function retryTool(state: RetryRenderPayload, rowId?: string) {
  return <RetryIndicator state={state} rowId={rowId}/>
}
