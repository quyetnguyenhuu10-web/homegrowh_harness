import { useState } from "react"
import { Icon } from "../../icons.js"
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
    ? running ? "Đang xem danh sách extension" : failed ? "Xem extension thất bại" : "Đã xem danh sách extension"
    : name === "ExtensionOpen"
      ? running ? "Đang mở extension" : failed ? "Mở extension thất bại" : "Đã mở extension"
      : running ? deploy && payload.install ? "Đang triển khai extension" : "Đang đăng extension"
        : denied ? "Đã từ chối triển khai extension" : failed ? "Triển khai extension thất bại"
          : deploy && payload.install ? "Đã triển khai extension" : "Đã đăng extension"
  const subject = "extensionId" in payload ? payload.extensionId : undefined
  const result = "hostResult" in payload && payload.hostResult !== undefined ? payload.hostResult
    : "hostError" in payload ? payload.hostError : undefined
  const body = result === undefined
    ? failed ? payload.failureMessage || "Extension tool thất bại." : "Không có dữ liệu kết quả."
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
  return <ToolFrame title={title} icon="plug" subject={subject} status={status}
    showSpinner={false} collapsible={false}>
    {!running && <div className="extension-tool__result" role="region" aria-label={`${name} tool result`}>
      <div className="extension-tool__result-header">
        <span>Tool result</span>
        <button type="button" title="Sao chép kết quả" aria-label="Sao chép kết quả"
          onClick={() => { void copy() }}>
          <Icon name={copied ? "check" : "copy"} size={14}/>
        </button>
      </div>
      <pre className="extension-tool__json"><code>{body}</code></pre>
    </div>}
  </ToolFrame>
}
