import type { ExtensionDeployApprovalView } from "./types.contract.js";

/** A user decision is required before the Host may publish an agent-built
 * extension. The same permission covers optional installation/hot refresh.
 */
export function ExtensionDeployPrompt({ approvals, onDecision }: {
  approvals: readonly ExtensionDeployApprovalView[]
  onDecision?: (requestId: string, allow: boolean) => void
}) {
  if (!approvals.length) return null
  return <div className="workspace-access-prompt" role="dialog"
    aria-label="Phê duyệt extension của Agent" data-tool-name="ExtensionDeploy">
    {approvals.map(approval => <div className="workspace-access-prompt__request"
      key={approval.requestId} data-request-id={approval.requestId}
      data-tool-call-id={approval.toolCallId}>
      <div className="workspace-access-prompt__copy">
        <div className="workspace-access-prompt__text">
          <p className="workspace-access-prompt__message">
            Agent muốn {approval.install ? "đưa lên cửa hàng và cài đặt" : "đưa lên cửa hàng (chưa cài đặt)"} extension{" "}
            <span className="workspace-access-prompt__path" title={approval.extensionId}>
              {approval.extensionId}
            </span>.
          </p>
          <p className="workspace-access-prompt__reason">
            Cấp quyền sẽ cho phép Host build, kiểm tra và đồng bộ bản extension này trong vùng panel do Host quản lý.
          </p>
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
