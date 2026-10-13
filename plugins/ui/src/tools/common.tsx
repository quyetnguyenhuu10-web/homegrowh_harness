import { useState, type ReactElement, type ReactNode } from "react"
import { Icon, type IconName } from "../icons.js"

/** Structural activity row only. Each tool owns its action, target, outcome and preview. */
export function ToolFrame({ title, icon, subject, outcome, preview, meta, children, initiallyOpen = false, failed = false, collapsible = true, status }: {
  title: string
  icon: IconName | ReactElement
  subject?: ReactNode
  outcome?: ReactNode
  preview?: ReactNode
  meta?: ReactNode
  children?: ReactNode
  initiallyOpen?: boolean
  failed?: boolean
  collapsible?: boolean
  status?: "running" | "completed" | "failed"
}) {
  const [open, setOpen] = useState(initiallyOpen)
  const toggle = collapsible && children !== undefined && children !== null
  const tone = status === "running" ? "running" : (status === "failed" || failed) ? "failed" : "neutral"
  return <section className={`tool-row tone-${tone}`}>
    <button type="button" className="tool-header" disabled={!toggle}
      aria-expanded={toggle ? open : undefined} onClick={() => setOpen((current) => !current)}>
      <span className="tool-indicator" data-tool-icon={typeof icon === "string" ? icon : "custom"}>
        {typeof icon === "string" ? <Icon name={icon} size={15}/> : icon}
      </span>
      <span className="tool-heading">
        <span className="tool-heading__primary">
          <span className="tool-title">{title}</span>
          {subject && <span className="tool-subject">{subject}</span>}
        </span>
        {!subject && meta && <span className="tool-detail">{meta}</span>}
      </span>
      {outcome && <span className="tool-outcome">{outcome}</span>}
      {tone === "failed" && <span className="tool-state" title="Failed"><Icon name="close" size={13}/></span>}
      {tone === "running" && <span className="tool-state" title="Running"><span className="spinner"/></span>}
      {toggle && <Icon name="chevron" size={13} className={`tool-disclosure${open ? " is-open" : ""}`}/>}
    </button>
    {preview && <div className="tool-preview">{preview}</div>}
    {(!toggle || open) && children && <div className="tool-expanded">{children}</div>}
  </section>
}
/** Format a path without losing the full original value in the expanded details. */
export function pathParts(path: string): { filename: string; directory: string } {
  const normalized = path.replace(/\\/g, "/")
  const cut = normalized.lastIndexOf("/")
  return cut < 0 ? { filename: normalized || "(unnamed)", directory: "" }
    : { filename: normalized.slice(cut + 1) || normalized, directory: normalized.slice(0, cut) }
}
export function countLines(value: string): number {
  return value.length === 0 ? 0 : value.replace(/\r/g, "").replace(/\n$/, "").split("\n").length
}
/** Inline preview is extracted from the actual tool output and never substituted for it. */
export function firstLines(value: string, limit = 2): string[] {
  return value.replace(/\r/g, "").split("\n").filter((line) => line.trim().length > 0).slice(0, limit)
}
export function ToolFailure({ message }: { message: string }) {
  return <div className="tool-failure">⎿ {message}</div>
}
export function CodePane({ content, className = "", maxLines = 12 }: { content: string; className?: string; maxLines?: number }) {
  const [copied, setCopied] = useState(false)
  const [copyFailed, setCopyFailed] = useState(false)
  const lineCount = content ? content.split("\n").length : 0
  const copy = async () => {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable")
      await navigator.clipboard.writeText(content)
      setCopied(true)
      setCopyFailed(false)
    } catch {
      setCopyFailed(true)
      setCopied(false)
    }
  }
  return <div className={`tool-code-panel ${className}`}>
    <div className="tool-code-panel__bar">
      <span className="tool-code-panel__label">OUTPUT</span>
      <span className="tool-code-panel__count">{lineCount} {lineCount === 1 ? "line" : "lines"}</span>
      <button type="button" className="tool-code-panel__copy" onClick={() => { void copy() }}
        aria-label="Copy tool output" title={copied ? "Copied" : copyFailed ? "Clipboard unavailable" : "Copy output"}>
        <Icon name={copied ? "check" : "copy"} size={13}/>
        <span>{copied ? "Copied" : copyFailed ? "Unavailable" : "Copy"}</span>
      </button>
    </div>
    <pre className="tool-output" style={{ maxHeight: `${maxLines * 1.5 + 1}em` }}>{content || "(empty)"}</pre>
  </div>
}
export const lines = (value: string) => value.length === 0 ? [] : value.replace(/\r/g, "").replace(/\n$/, "").split("\n")
