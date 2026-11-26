import { useState } from "react"
import { Icon } from "../../icons.shared_leaf.js"
import { translate } from "../../../i18n/locale.shared_leaf.js"
import { useCopyFeedback } from "../../copy_feedback.shared_leaf.js"
import type { SessionPermissionsRenderPayload } from "../../tool_renderer.types.js"
// Reuse the TerminalRun/Shell disclosure and bubble surfaces; no private sweep logic.
import "../shell/styles.css"

/** UI-only API. The value is the original Session V2 result, never modelText. */
export function sessionPermissionsTool(payload: SessionPermissionsRenderPayload,
  status: "running" | "completed" = "completed",
  copyText?: (text: string) => Promise<void>) {
  return <SessionPermissionsView payload={payload} status={status} copyText={copyText}/>
}

function ShieldCodeIcon() {
  return <svg width="15" height="15" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/>
    <path d="m10 9-3 3 3 3M14 9l3 3-3 3"/>
  </svg>
}

function SessionPermissionsView({ payload, status, copyText }: {
  payload: SessionPermissionsRenderPayload
  status: "running" | "completed"
  copyText?: (text: string) => Promise<void>
}) {
  const [expanded, setExpanded] = useState(false)
  const [copied, setCopied] = useCopyFeedback()
  const completed = status === "completed"
  // The native model-facing projection is an extra field, not UI permission data.
  // Every displayed permission comes from the original structured tool result.
  const original = payload.result
  const visible = original && Object.fromEntries(Object.entries(original)
    .filter(([name]) => name !== "modelText"))
  const body = visible ? JSON.stringify(visible, null, 2)
    : payload.error != null ? JSON.stringify(payload.error, null, 2)
      : payload.failureMessage ?? ""
  const copy = async () => {
    try {
      if (copyText) await copyText(body)
      else {
        if (!navigator.clipboard?.writeText) throw Error("Clipboard unavailable")
        await navigator.clipboard.writeText(body)
      }
      setCopied(true)
    } catch { setCopied(false) }
  }
  return <section className="tool-row shell-tool session-permissions-tool" data-expanded={expanded}>
    <button type="button" className="tool-header shell-tool__summary"
      disabled={!completed} aria-expanded={completed ? expanded : undefined}
      data-tool-default-collapsed={completed ? "true" : undefined}
      onClick={() => setExpanded(current => !current)}>
      <span className="tool-indicator" data-tool-icon="shield-code"><ShieldCodeIcon/></span>
      <span className="shell-tool__heading">
        <span className="tool-title shell-tool__name">{translate(completed
          ? "tool.sessionPermissions.done" : "tool.sessionPermissions.running")}</span>
      </span>
      {completed && <Icon name="chevron" size={14}
        className={`shell-tool__chevron${expanded ? " is-open" : ""}`}/>}
    </button>
    {completed && expanded && <div className="shell-tool__bubble">
      <div className="shell-tool__output-area">
        <button type="button" className="shell-tool__copy"
          aria-label={translate(copied ? "tool.output.copied" : "tool.output.copy")}
          title={translate(copied ? "tool.output.copied" : "tool.output.copy")}
          onClick={() => { void copy() }}><Icon name={copied ? "check" : "copy"} size={14}/></button>
        <pre className="shell-tool__output">{body}</pre>
      </div>
    </div>}
  </section>
}
