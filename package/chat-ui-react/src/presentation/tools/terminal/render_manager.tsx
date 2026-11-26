import { useState } from "react"
import { Icon } from "../../icons.shared_leaf.js"
import { translate } from "../../../i18n/locale.shared_leaf.js"
import { useCopyFeedback } from "../../copy_feedback.shared_leaf.js"
import type { TerminalRenderPayload } from "./types.js"
// oxlint-disable-next-line import/no-unassigned-import -- stylesheet bundled for terminal manager
import "./styles.css"

type ManagedCommand = {
  terminalId?: string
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
    `Status: ${entry.status || "unknown"}`,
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
  const label = id || (selectedIds.length ? selectedIds.join(", ") : translate("tool.terminal.all"))
  const commands = commandsFrom(result?.commands)
  const grouped: unknown = payload.terminalStates ?? result?.terminals
  // A killed terminal has no remaining log file but still has its native
  // terminal status. Preserve that row instead of silently hiding the ID.
  if (Array.isArray(grouped)) for (const state of grouped) {
    if (!state || typeof state !== "object" || !("terminalId" in state)) continue
    const terminalId = string(state.terminalId)
    if (!terminalId || commands.some(command => command.terminalId === terminalId)) continue
    commands.push({ terminalId, command: "",
      status: string("status" in state ? state.status : undefined),
      finishReason: null,
      logPath: string("logPath" in state ? state.logPath : undefined),
      exitCode: "exitCode" in state && typeof state.exitCode === "number" ? state.exitCode : null })
  }
  if (id && commands.length === 0 && typeof result?.status === "string")
    commands.push({ terminalId: id, command: "", status: result.status,
      finishReason: null, logPath: string(result.logPath),
      exitCode: typeof result.exitCode === "number" ? result.exitCode : null })
  const output = formatTerminalManagerText(commands)

  return <section className="tool-row shell-tool terminal-manager"
    data-expanded={expanded}>
    <button type="button" className="tool-header shell-tool__summary"
      aria-expanded={expanded} data-tool-default-collapsed="true" onClick={() => setExpanded(value => !value)} title={label}>
      <span className="tool-indicator" data-tool-icon="scroll-text">
        <Icon name="scroll-text" size={15}/>
      </span>
      <span className="shell-tool__heading">
        <span className="tool-title shell-tool__name">{translate("tool.terminal.manager")}</span>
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
        <div className="terminal-manager__output" role="region" aria-label={translate("tool.terminal.commands")}>
          {commands.length === 0 ? <span className="shell-tool__empty">{translate("tool.terminal.noCommands")}</span>
              : commands.map((entry, index) => <div className="terminal-manager__entry"
                key={`${entry.terminalId ?? id}:${index}`}>
                <div className="terminal-manager__entry-heading">
                  <span className="terminal-manager__command-id">{entry.terminalId || id || "?"}</span>
                  <span className={`terminal-manager__status${entry.status === "running" ? " is-running" : ""}`}>
                    {entry.status === "running" ? translate("tool.status.running")
                      : entry.status === "completed" ? translate("tool.status.done")
                        : entry.status === "failed" ? translate("tool.status.failed") : entry.status || "unknown"}
                  </span>
                </div>
                <pre className="terminal-manager__command">{entry.command || "(no command)"}</pre>
                <div className="terminal-manager__meta">
                  {entry.exitCode !== undefined && <>
                    <span className="terminal-manager__meta-label">{translate("tool.terminal.exitCode")}</span>
                    <span>{entry.exitCode ?? "null"}</span>
                  </>}
                  <span className="terminal-manager__meta-label">{translate("tool.terminal.finishReason")}</span>
                  <span>{entry.finishReason ?? "null"}</span>
                  <span className="terminal-manager__meta-label">{translate("tool.terminal.logPath")}</span>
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
