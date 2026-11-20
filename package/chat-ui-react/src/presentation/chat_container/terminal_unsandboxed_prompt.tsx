import type { TerminalUnsandboxedApprovalView } from "./types.contract.js"

/** Interactive consent is scoped to one pending native TerminalRun call. */
export function TerminalUnsandboxedPrompt({ approvals, onDecision }: {
  approvals: readonly TerminalUnsandboxedApprovalView[]
  onDecision?: (requestId: string, allow: boolean) => void
}) {
  if (!approvals.length) return null
  return <div className="workspace-access-prompt" role="dialog"
    aria-label="Phê duyệt TerminalRun không sandbox" data-tool-name="TerminalRun">
    {approvals.map(approval => <div className="workspace-access-prompt__request"
      key={approval.requestId} data-request-id={approval.requestId}
      data-tool-call-id={approval.toolCallId}
      data-child-index={approval.childIndex}>
      <div className="workspace-access-prompt__copy">
        <div className="workspace-access-prompt__text">
          <p className="workspace-access-prompt__message">
            Chạy ngoài sandbox? Agent yêu cầu TerminalRun{approval.childId ? ` (Execute: ${approval.childId})` : ""}.
          </p>
          <p className="workspace-access-prompt__reason">
            Cho phép sẽ chạy {approval.commands.length} lệnh với quyền của người dùng Desktop, không qua giới hạn sandbox của phiên. Hãy kiểm tra lệnh trước khi duyệt.
          </p>
          <pre className="workspace-access-prompt__commands">{approval.commands.join("\n")}</pre>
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
