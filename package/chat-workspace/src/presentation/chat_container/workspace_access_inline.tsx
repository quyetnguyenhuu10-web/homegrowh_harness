import type { ChatRenderItem, WorkspaceAccessApprovalView } from "./types.js"
import type { RenderToolPayloadMap } from "../tool_renderer.types.js"

/** Consent remains correlated with the exact native tool call. */
export function approvalsForToolGroup(items: readonly ChatRenderItem[],
  pending: readonly WorkspaceAccessApprovalView[]): readonly WorkspaceAccessApprovalView[] {
  const calls = new Set(items.flatMap(item => item.type === "tool"
    && item.name === "RequestWorkspaceAccess" && item.callId ? [item.callId] : []))
  return pending.filter(approval => !!approval.toolCallId && calls.has(approval.toolCallId))
}

/** The tool history keeps only the durable request status. Approval controls live in the composer. */
export function WorkspaceAccessInline({ payload, status }: {
  payload: RenderToolPayloadMap["RequestWorkspaceAccess"]
  status: "running" | "completed" | "failed"
}) {
  const decision = payload.decision === "approved" || payload.decision === "denied"
    ? payload.decision : payload.status === "approved" || payload.status === "denied"
      ? payload.status : undefined
  const path = payload.path || "Không có đường dẫn"
  const allowed = decision === "approved" || decision === undefined && payload.success === true
  const message = status === "running"
    ? `Đang xin quyền ghi vào thư mục ${path}`
    : `Đã xin quyền ghi vào ${path} (kết quả: ${allowed ? "đã cho phép" : "từ chối"})`
  return <section className="tool-row workspace-access-inline" role="status"
    data-status={status} data-decision={decision} aria-label={message}>
    <div className="tool-header workspace-access-inline__header">
      <span className="tool-heading__primary workspace-access-inline__title" data-running={status === "running"}>
        {message}
      </span>
    </div>
  </section>
}

/**
 * The pending consent surface is rendered by ChatComposer, outside the transcript
 * scroll container, while retaining the RequestWorkspaceAccess correlation.
 */
export function WorkspaceAccessPrompt({ approvals, onDecision }: {
  approvals: readonly WorkspaceAccessApprovalView[]
  onDecision?: (requestId: string, allow: boolean) => void
}) {
  if (approvals.length === 0) return null
  return <div className="workspace-access-prompt" role="dialog"
    aria-label="Xin quyền ghi vào thư mục" data-tool-name="RequestWorkspaceAccess">
    {approvals.map(approval => <div className="workspace-access-prompt__request"
      key={approval.requestId} data-request-id={approval.requestId}
      data-tool-call-id={approval.toolCallId}>
      <div className="workspace-access-prompt__copy">
        <div className="workspace-access-prompt__text">
          <p className="workspace-access-prompt__message">
            Đang xin quyền ghi vào thư mục <span className="workspace-access-prompt__path" title={approval.path}>{approval.path}</span>
          </p>
          {approval.reason && <p className="workspace-access-prompt__reason">{approval.reason}</p>}
        </div>
      </div>
      <div className="workspace-access-prompt__actions">
        <button type="button" className="workspace-access-prompt__deny"
          onClick={() => onDecision?.(approval.requestId, false)}>Từ chối</button>
        <button type="button" className="workspace-access-prompt__allow"
          onClick={() => onDecision?.(approval.requestId, true)}>Cho phép</button>
      </div>
    </div>)}
  </div>
}
