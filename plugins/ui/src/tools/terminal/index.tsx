import { CodePane, ToolFailure, ToolFrame, countLines, firstLines } from "../common.js"
import type { TerminalRenderPayload } from "./types.js"

const str = (v: unknown): string => typeof v === "string" ? v : ""
const int = (v: unknown): string => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? String(v) : "?"
const printable = (v: string) => v.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")

/** Terminal owns six action-specific summaries; transport/IPC are never accessed here. */
export function terminal(payload: TerminalRenderPayload) {
  const args = payload.arguments
  const result = payload.result ?? {}
  const id = str(args.terminalId) || str(result.terminalId)
  const action = payload.action
  const command = str(args.command)
  const output = str(result.ansiOutput) || str(result.output)
  const valid = ["run", "write", "read", "status", "resize", "kill"].includes(action)
  const icon = action === "write" ? "keyboard" : action === "read" ? "scroll-text"
    : action === "status" ? "activity" : action === "resize" ? "maximize"
    : action === "kill" ? "square-x" : "square-terminal"

  const title = !payload.success ? "Terminal failed" : action === "run" ? "Start terminal"
    : action === "write" ? "Send to terminal" : action === "read" ? "Terminal output"
    : action === "status" ? "Check terminal" : action === "resize" ? "Resize terminal"
    : action === "kill" ? "Stop terminal" : "Unknown terminal action"

  const subject = action === "run" || action === "write" ? command || id : id || action
  const outcome = !payload.success ? "Error" : action === "run" ? str(result.status) || "Started"
    : action === "write" ? (result.bytes == null ? "Sent" : `${int(result.bytes)} bytes`)
    : action === "read" ? `${countLines(output)} lines`
    : action === "status" ? result.running === true ? "Running"
      : result.running === false ? (result.exitCode == null ? "Exited" : `Exit ${int(result.exitCode)}`) : "Unknown"
    : action === "resize" ? `${int(result.columns ?? args.columns)} × ${int(result.rows ?? args.rows)}`
    : action === "kill" ? result.killed === true ? "Stopped" : "Unconfirmed" : "Unsupported"

  const preview = !payload.success ? <ToolFailure message={payload.failureMessage || "Terminal operation failed"}/>
    : action === "run" ? <div className="tool-preview__path">{str(args.workdir) || "Default working directory"}</div>
    : action === "write" ? <div className="tool-preview__command">
      {args.stopBefore === true ? "Ctrl+C → " : ""}{command || "(empty input)"}
    </div>
    : action === "read" ? <div className="tool-preview__terminal">{firstLines(printable(output), 3).slice(-2)
      .map((line, index) => <div key={index}>{line}</div>)}
      {!output && <div>No new output</div>}
      {result.truncated === true && <div className="tool-warning">Earlier output truncated</div>}
    </div>
    : action === "status" ? <div className="tool-preview__path">
      {result.pid != null ? `Process ${int(result.pid)}` : "Process state"}
      {result.exitCode != null ? ` · exit code ${int(result.exitCode)}` : ""}
    </div>
    : action === "resize" ? <div className="tool-preview__path">Terminal viewport updated</div>
    : action === "kill" ? <div className="tool-preview__path">
      {result.killed === true ? "Termination acknowledged" : "Termination not confirmed"}
    </div> : <span>Unsupported action: {action}</span>

  return <ToolFrame title={title} icon={icon} subject={subject} outcome={outcome}
    preview={preview} failed={!payload.success || !valid}
    collapsible={payload.success && valid}>
    {payload.success && valid && <div className="tool-terminal">
      {id && <div className="tool-technical">Terminal ID: {id}</div>}
      {action === "run" && <>
        <div className="tool-technical">State: {str(result.status) || "unknown"} · shell: {str(args.shell) || "auto"}</div>
        {result.pid != null && <div>PID: {int(result.pid)}</div>}
        {args.workdir && <div>Working directory: {str(args.workdir)}</div>}
        {(args.columns != null || args.rows != null) && <div>Viewport: {int(args.columns)} × {int(args.rows)}</div>}
        {command && <CodePane content={command}/>}
      </>}
      {action === "write" && <>
        <div className="tool-technical">Ctrl+C before input: {args.stopBefore === true ? "yes" : "no"}</div>
        {result.bytes != null && <div>Bytes sent: {int(result.bytes)}</div>}
        {command && <CodePane content={command}/>}
      </>}
      {action === "read" && <>
        <div className="tool-technical">Cursor: {int(args.cursor)} → {int(result.cursor)} · limit {int(args.limit)} bytes</div>
        {result.baseCursor != null && <div>Base cursor: {int(result.baseCursor)}</div>}
        <CodePane content={output || "(no new output)"}/>
      </>}
      {action === "status" && <>
        <div>Running: {result.running === true ? "yes" : result.running === false ? "no" : "unknown"}</div>
        {result.pid != null && <div>PID: {int(result.pid)}</div>}
        {result.exitCode != null && <div>Exit code: {int(result.exitCode)}</div>}
      </>}
      {action === "resize" && <div>Dimensions: {int(result.columns ?? args.columns)} columns × {int(result.rows ?? args.rows)} rows</div>}
      {action === "kill" && <div>Acknowledged: {result.killed === true ? "yes" : "no"}</div>}
    </div>}
  </ToolFrame>
}
