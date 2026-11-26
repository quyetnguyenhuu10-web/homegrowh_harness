import { useState } from "react"
import { Icon } from "../../icons.shared_leaf.js"
import { translate } from "../../../i18n/locale.shared_leaf.js"
import { useCopyFeedback } from "../../copy_feedback.shared_leaf.js"
import type { AnsiLine } from "./ansi.contract.js"
// oxlint-disable-next-line import/no-unassigned-import -- bundled shell presentation
import "./styles.css"

function CopyShellText({ value, label, copyText }: {
  value: string; label: string; copyText?: (text: string) => Promise<void>
}) {
  const [copied, setCopied] = useCopyFeedback()
  const copy = async () => {
    try {
      if (copyText) await copyText(value)
      else {
        if (!navigator.clipboard?.writeText) throw Error("Clipboard unavailable")
        await navigator.clipboard.writeText(value)
      }
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }
  return <button type="button" className="shell-tool__copy" title={copied ? "Đã sao chép" : label}
    aria-label={copied ? "Đã sao chép" : label} onClick={() => { void copy() }}>
    <Icon name={copied ? "check" : "copy"} size={14}/>
  </button>
}

function Shell({ command, output, seconds, status, copyText, parseOutput }: {
  command: string; output: string; seconds?: number; status?: "running" | "completed"
  copyText?: (text: string) => Promise<void>
  parseOutput: (output: string) => AnsiLine[]
}) {
  const [expanded, setExpanded] = useState(false)
  const lines = expanded ? parseOutput(output) : []
  const action = translate(status === "running" ? "tool.shell.running" : "tool.shell.finished")
  const duration = typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0
    ? translate("tool.shell.duration", { action, seconds }) : action

  return <section className="tool-row shell-tool" data-expanded={expanded}>
    <button type="button" className="tool-header shell-tool__summary"
      aria-expanded={expanded} data-tool-default-collapsed="true" onClick={() => setExpanded((value) => !value)}
      title={command}>
      <span className="tool-indicator" data-tool-icon="square-terminal">
        <Icon name="square-terminal" size={15}/>
      </span>
      <span className="shell-tool__heading">
        <span className="tool-title shell-tool__name">{duration}</span>
        {!expanded && <span className="shell-tool__detail" title={command}>{command || "(no command)"}</span>}
      </span>
      <Icon name="chevron" size={14} className={`shell-tool__chevron${expanded ? " is-open" : ""}`}/>
    </button>
    {expanded && <div className="shell-tool__bubble">
      <div className="shell-tool__command-area">
        <CopyShellText value={command} label={translate("tool.shell.copy")} copyText={copyText}/>
        <pre className="shell-tool__command"><code>{command}</code></pre>
      </div>
      <div className="shell-tool__output-area">
        <CopyShellText value={output} label="Sao chép đầu ra" copyText={copyText}/>
        <pre className="shell-tool__output" role="region" aria-label={translate("tool.shell.output")}>
          {lines.length === 0 ? <span className="shell-tool__empty">(no output)</span> :
            lines.map((line, index) => <span className="shell-tool__line" key={index}>
              {line.map((chunk, i) => <span key={i} style={chunk.style}>{chunk.text}</span>)}
              {index < lines.length - 1 ? "\n" : null}
            </span>)}
        </pre>
      </div>
    </div>}
  </section>
}

/** Standalone Shell presentation; lifetime and elapsed time belong to the caller's handle. */
export function shell(command: string, output = "", seconds?: number, status?: "running" | "completed",
  copyText?: (text: string) => Promise<void>, parseOutput?: (output: string) => AnsiLine[]) {
  if (!parseOutput) throw Error("Shell presentation requires caller-composed ANSI parser")
  return <Shell command={command} output={output} seconds={seconds} status={status}
    copyText={copyText} parseOutput={parseOutput}/>
}
