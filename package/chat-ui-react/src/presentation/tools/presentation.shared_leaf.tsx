import { useState, type ComponentType, type ReactElement, type ReactNode } from "react"
import type { IconName } from "../icons.contract.js"

/**
 * @shared-leaf-reason: ComputerUse, extension, glob, grep, SendMessage,
 * terminal and TodoWrite each render their own data through the same tool
 * frame and copy feedback controls.
 * @shared-leaf-alternatives: Duplicating frame DOM or clipboard handling
 * would drift focus/ARIA and error semantics; no single tool owns the others.
 */
/** Structural activity row only. Each tool owns its action, target, outcome and preview. */
export function ToolFrame({ title, icon, subject, outcome, preview, meta, children, initiallyOpen = false, collapsible = true, className, status, showSpinner = true, IconView, runningLabel }: {
  title: string
  icon: IconName | ReactElement
  subject?: ReactNode
  outcome?: ReactNode
  preview?: ReactNode
  meta?: ReactNode
  children?: ReactNode
  initiallyOpen?: boolean
  collapsible?: boolean
  className?: string
  status?: "running" | "completed"
  showSpinner?: boolean
  IconView: ComponentType<{ name: IconName; size?: number; className?: string }>
  runningLabel: string
}) {
  const [open, setOpen] = useState(initiallyOpen)
  const toggle = collapsible && children !== undefined && children !== null
  const tone = status === "running" ? "running" : "neutral"
  return <section className={`tool-row tone-${tone}${className ? ` ${className}` : ""}`}>
    <button type="button" className="tool-header" disabled={!toggle}
      aria-expanded={toggle ? open : undefined} data-tool-default-collapsed={toggle && !initiallyOpen ? "true" : undefined}
      onClick={() => setOpen((current) => !current)}>
      <span className="tool-indicator" data-tool-icon={typeof icon === "string" ? icon : "custom"}>
        {typeof icon === "string" ? <IconView name={icon} size={15}/> : icon}
      </span>
      <span className="tool-heading">
        <span className="tool-heading__primary">
          <span className="tool-title">{title}</span>
          {subject && <span className="tool-subject">{subject}</span>}
        </span>
        {!subject && meta && <span className="tool-detail">{meta}</span>}
      </span>
      {outcome && <span className="tool-outcome">{outcome}</span>}
      {tone === "running" && showSpinner && <span className="tool-state"
        title={runningLabel}><span className="spinner"/></span>}
      {toggle && <IconView name="chevron" size={13}
        className={`tool-disclosure${open ? " is-open" : ""}`}/>}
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
