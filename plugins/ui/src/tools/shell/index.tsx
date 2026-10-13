import { useState } from "react"
import { Icon } from "../../icons.js"
import { parseAnsiOutput } from "./ansi.js"
import "./styles.css"

function CopyShellText({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value)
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

function Shell({ command, output, description }: { command: string; output: string; description: string }) {
  const [expanded, setExpanded] = useState(false)
  const lines = expanded ? parseAnsiOutput(output) : []

  return <section className="tool-row shell-tool" data-expanded={expanded}>
    <button type="button" className="tool-header shell-tool__summary"
      aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}
      title={expanded ? description || command : command}>
      <span className="tool-indicator" data-tool-icon="square-terminal">
        <Icon name="square-terminal" size={15}/>
      </span>
      <span className="shell-tool__heading">
        <span className="tool-title shell-tool__name">Shell</span>
        <span className="shell-tool__detail" title={expanded ? description || command : command}>
          {expanded ? description || command : command}
        </span>
      </span>
      <Icon name="chevron" size={14} className={`shell-tool__chevron${expanded ? " is-open" : ""}`}/>
    </button>
    {expanded && <div className="shell-tool__bubble">
      <div className="shell-tool__command-area">
        <CopyShellText value={command} label="Sao chép lệnh"/>
        <pre className="shell-tool__command"><code>{command}</code></pre>
      </div>
      <div className="shell-tool__output-area">
        <CopyShellText value={output} label="Sao chép đầu ra"/>
        <pre className="shell-tool__output" role="region" aria-label="Đầu ra Shell">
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

/** Identical public API to TUI: shell(command, output, description). */
export function shell(command: string, output: string, description: string) {
  return <Shell command={command} output={output} description={description}/>
}
