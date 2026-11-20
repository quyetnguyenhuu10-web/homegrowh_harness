import { useState } from "react"
import { Icon } from "../../icons.shared_leaf.js"
import { translate } from "../../../i18n/locale.shared_leaf.js"
import { ToolFrame } from "../presentation.shared_leaf.js"
import type { RenderToolPayloadMap } from "../../tool_renderer.types.js"
// oxlint-disable-next-line import/no-unassigned-import -- extension presentation styles
import "./styles.css"

type ExtensionName = "ExtensionDeploy" | "ExtensionList" | "ExtensionOpen"
type ExtensionPayload = RenderToolPayloadMap[ExtensionName]

/** Values are projected by tool_status.json from the *matched* Session V2
 * result. The renderer does not inspect provider history or make Host calls. */
export function extensionTool(name: ExtensionName, payload: ExtensionPayload,
  status: "running" | "completed" = "completed", copyText?: (text: string) => Promise<void>) {
  return <ExtensionView name={name} payload={payload} status={status} copyText={copyText}/>
}

function ExtensionView({ name, payload, status, copyText }: {
  name: ExtensionName; payload: ExtensionPayload
  status: "running" | "completed"; copyText?: (text: string) => Promise<void>
}) {
  const [copied, setCopied] = useState(false)
  const deploy = name === "ExtensionDeploy" && "install" in payload
  const denied = "decision" in payload && payload.decision === "denied"
  const failed = payload.success === false
  const running = status === "running"
  const title = name === "ExtensionList"
    ? translate(running ? "tool.extension.listRunning" : failed ? "tool.extension.listFailed" : "tool.extension.listDone")
    : name === "ExtensionOpen"
      ? translate(running ? "tool.extension.openRunning" : failed ? "tool.extension.openFailed" : "tool.extension.openDone")
      : running ? deploy && payload.install ? translate("tool.extension.deployRunning") : translate("tool.extension.publishedRunning")
        : denied ? translate("tool.extension.denied") : failed ? translate("tool.extension.deployFailed")
          : deploy && payload.install ? translate("tool.extension.deployDone") : translate("tool.extension.publishedDone")
  const subject = "extensionId" in payload ? payload.extensionId : undefined
  const result = "hostResult" in payload && payload.hostResult !== undefined ? payload.hostResult
    : "hostError" in payload ? payload.hostError : undefined
  const body = result === undefined
    ? failed ? payload.failureMessage || translate("tool.extension.failed") : translate("tool.extension.noResult")
    : JSON.stringify(result, null, 2)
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
  return <ToolFrame IconView={Icon} runningLabel={translate("tool.status.running")} title={title} icon="plug" subject={subject} status={status}
    className="extension-tool" showSpinner={false} initiallyOpen={false}
    collapsible={!running}>
    {!running && <div className="extension-tool__result" role="region" aria-label={`${name} tool result`}>
      <div className="extension-tool__result-header">
        <span>{translate("tool.result")}</span>
        <button type="button" title={translate("tool.extension.copy")} aria-label={translate("tool.extension.copy")}
          onClick={() => { void copy() }}>
          <Icon name={copied ? "check" : "copy"} size={14}/>
        </button>
      </div>
      <pre className="extension-tool__json"><code>{body}</code></pre>
    </div>}
  </ToolFrame>
}
