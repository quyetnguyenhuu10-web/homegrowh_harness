import { useState } from "react"
import { Icon } from "../../icons.js"
import { useCopyFeedback } from "../../copy_feedback.js"
import type { TerminalRenderPayload } from "./types.js"
// oxlint-disable-next-line import/no-unassigned-import -- stylesheet bundled for terminal manager
import "./styles.css"

type ManagedCommand = {
  terminalId?: string
  commandId: string
  command: string
  status: string
  finishReason: string | null
  logPath: string
  exitCode?: number | null
}

const string = (value: unknown): string => typeof value === "string" ? value : ""

function commandsFrom(value: unknown): ManagedCommand[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry: unknown): ManagedCommand[] => {
    if (typeof entry !== "object" || entry === null) return []
    return [{
      terminalId: string("terminalId" in entry ? entry.terminalId : undefined),
      commandId: string("commandId" in entry ? entry.commandId : undefined),
      command: string("command" in entry ? entry.command : undefined),
      status: string("status" in entry ? entry.status : undefined),
      finishReason: "finishReason" in entry && typeof entry.finishReason === "string" ? entry.finishReason : null,
      logPath: string("logPath" in entry ? entry.logPath : undefined),
      exitCode: "exitCode" in entry && typeof entry.exitCode === "number" ? entry.exitCode : null,
    }]
  })
}

/** Plain text for copy; the visible manager uses labeled, spaced command entries. */
export function formatTerminalManagerText(commands: readonly ManagedCommand[]): string {
  if (commands.length === 0) return "No commands"
  return commands.map(entry => [
    ...(entry.terminalId ? [`Terminal: ${entry.terminalId}`] : []),
    `Command ${entry.commandId || "?"} · ${entry.status || "unknown"}`,
    entry.command || "(no command)",
    ...(entry.exitCode === undefined ? [] : [`Exit code: ${entry.exitCode ?? "null"}`]),
    `Finish reason: ${entry.finishReason ?? "null"}`,
    `Log: ${entry.logPath || "—"}`,
  ].join("\n")).join("\n\n")
}

function CopyManagerText({ text, label, copyText }: {
  text: string; label: string; copyText?: (value: string) => Promise<void>
}) {
  const [copied, setCopied] = useCopyFeedback()
  const copy = async () => {
    try {
      if (copyText) await copyText(text)
      else {
        if (!navigator.clipboard?.writeText) throw Error("Clipboard unavailable")
        await navigator.clipboard.writeText(text)
      }
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }
  return <button type="button" className="shell-tool__copy"
    title={copied ? "Đã sao chép" : label} aria-label={copied ? "Đã sao chép" : label}
    onClick={() => { void copy() }}>
    <Icon name={copied ? "check" : "copy"} size={14}/>
  </button>
}

/** Dedicated TerminalManager UI; all data comes from its existing tool result. */
function TerminalManagerView({ payload, copyText }: {
  payload: TerminalRenderPayload; copyText?: (text: string) => Promise<void>
}) {
  const [expanded, setExpanded] = useState(false)
  const result = payload.result
  const id = string(payload.arguments.terminalId) || string(result?.terminalId)
  const selectedIds = Array.isArray(result?.terminalIds) ? result.terminalIds.filter(
    (item): item is string => typeof item === "string") : Array.isArray(payload.arguments.terminalIds)
    ? payload.arguments.terminalIds.filter((item): item is string => typeof item === "string") : []
  const label = id || (selectedIds.length ? selectedIds.join(", ") : "All terminals")
  const multiple = !id
  const commands = commandsFrom(result?.commands)
  const output = formatTerminalManagerText(commands)

  return <section className="tool-row shell-tool terminal-manager"
    data-expanded={expanded}>
    <button type="button" className="tool-header shell-tool__summary"
      aria-expanded={expanded} onClick={() => setExpanded(value => !value)} title={label}>
      <span className="tool-indicator" data-tool-icon="scroll-text">
        <Icon name="scroll-text" size={15}/>
      </span>
      <span className="shell-tool__heading">
        <span className="tool-title shell-tool__name">Manager terminal</span>
        <span className="shell-tool__detail" title={label}>{label}</span>
      </span>
      <Icon name="chevron" size={14} className={`shell-tool__chevron${expanded ? " is-open" : ""}`}/>
    </button>
    {expanded && <div className="shell-tool__bubble">
      <div className="shell-tool__command-area">
        <CopyManagerText text={selectedIds.length ? selectedIds.join("\n") : label}
          label="Sao chép terminal ID" copyText={copyText}/>
        <pre className="shell-tool__command"><code>{label}</code></pre>
      </div>
      <div className="shell-tool__output-area">
        <CopyManagerText text={output} label="Sao chép danh sách command" copyText={copyText}/>
        <div className="terminal-manager__output" role="region" aria-label="Terminal commands">
          {commands.length === 0 ? <span className="shell-tool__empty">No commands</span>
              : commands.map((entry, index) => <div className="terminal-manager__entry"
                key={`${entry.terminalId ?? id}:${entry.commandId}:${index}`}>
                <div className="terminal-manager__entry-heading">
                  {multiple && <span className="terminal-manager__command-id">{entry.terminalId || "?"}</span>}
                  <span className="terminal-manager__command-id">#{entry.commandId || "?"}</span>
                  <span className={`terminal-manager__status${entry.status === "running" ? " is-running" : ""}`}>
                    {entry.status || "unknown"}
                  </span>
                </div>
                <pre className="terminal-manager__command">{entry.command || "(no command)"}</pre>
                <div className="terminal-manager__meta">
                  {entry.exitCode !== undefined && <>
                    <span className="terminal-manager__meta-label">Exit code</span>
                    <span>{entry.exitCode ?? "null"}</span>
                  </>}
                  <span className="terminal-manager__meta-label">Finish reason</span>
                  <span>{entry.finishReason ?? "null"}</span>
                  <span className="terminal-manager__meta-label">Log path</span>
                  <span className="terminal-manager__path">{entry.logPath || "—"}</span>
                </div>
              </div>)}
        </div>
      </div>
    </div>}
  </section>
}

/** Public tool renderer follows renderTool(name, payload) like other tool leaves. */
export function terminalManager(payload: TerminalRenderPayload, copyText?: (text: string) => Promise<void>) {
  return <TerminalManagerView payload={payload} copyText={copyText}/>
}
