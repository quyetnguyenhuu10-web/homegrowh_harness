import { useMemo, useState } from "react"
import { Icon } from "../../icons.js"
import "./styles.css"

/** Diff owns newline normalization for both Edit and Write presentation. */
export const lines = (value: string) => value.length === 0 ? []
  : value.replace(/\r/g, "").replace(/\n$/, "").split("\n")

export type DiffRow = {
  type: "added" | "removed"
  oldLine: number | null
  newLine: number | null
  text: string
}

/**
 * Edit is a replacement operation, not a full-file comparison.
 * Every oldContent line is removed (red), then every newContent line is added
 * (green), even if text happens to match in both strings.
 */
export function buildDiffRows(oldContent: string, newContent: string, startLine = 1): DiffRow[] {
  const offset = Math.max(0, startLine - 1)
  return [
    ...lines(oldContent).map((text, i): DiffRow =>
      ({ type: "removed", oldLine: offset + i + 1, newLine: null, text })),
    ...lines(newContent).map((text, i): DiffRow =>
      ({ type: "added", oldLine: null, newLine: offset + i + 1, text })),
  ]
}

/** Copy source inputs as requested: every NEW line with '+', then every OLD line with '-'. */
export function formatDiffCopy(oldContent: string, newContent: string): string {
  return [
    ...lines(newContent).map((line) => `+ ${line}`),
    ...lines(oldContent).map((line) => `- ${line}`),
  ].join("\n")
}

export function DiffBubble({ path, oldContent, newContent, startLine = 1, context = 3, mode }: {
  path: string
  oldContent: string
  newContent: string
  startLine?: number
  context?: number
  mode: "edit" | "write"
}) {
  const [copied, setCopied] = useState(false)
  const [copyFailed, setCopyFailed] = useState(false)
  void context // Maintains existing TUI argument shape; not a diff comparison window.
  const rows = useMemo(() => buildDiffRows(oldContent, newContent, startLine),
    [oldContent, newContent, startLine])
  const added = lines(newContent).length
  const removed = lines(oldContent).length
  const copy = async () => {
    try {
      const text = formatDiffCopy(oldContent, newContent)
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text)
      } else {
        // Local Electron file:// previews may not expose navigator.clipboard.
        // Use the browser's selection-based copy; never call a host/preload API.
        const textarea = document.createElement("textarea")
        const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null
        textarea.value = text
        textarea.style.position = "fixed"
        textarea.style.opacity = "0"
        document.body.appendChild(textarea)
        let succeeded = false
        try {
          textarea.focus()
          textarea.select()
          succeeded = document.execCommand("copy")
        } finally {
          textarea.remove()
          previouslyFocused?.focus()
        }
        if (!succeeded) throw Error("Clipboard unavailable")
      }
      setCopied(true)
      setCopyFailed(false)
    } catch {
      setCopied(false)
      setCopyFailed(true)
    }
  }
  return <div className={`file-diff-bubble file-diff-bubble--${mode}`}>
    <div className="file-diff-bubble__header">
      <span className="file-diff-bubble__filename" title={path}>
        {path.replace(/\\/g, "/").replace(/\/+$/, "").split("/").at(-1) || path || "file"}
      </span>
      <span className="file-diff-bubble__stats">
        <span className="file-diff-bubble__added">+{added}</span>
        {mode === "edit" && <span className="file-diff-bubble__removed">-{removed}</span>}
      </span>
      <button type="button" className="file-diff-bubble__copy"
        title={copied ? "Copied" : copyFailed ? "Clipboard unavailable" : "Copy old and new content"}
        aria-label={copied ? "Copied" : copyFailed ? "Clipboard unavailable" : "Copy old and new content"}
        onClick={() => { void copy() }}>
        <Icon name={copied ? "check" : "copy"} size={14}/>
      </button>
    </div>
    <div className="file-diff-bubble__body" role="region" aria-label={mode === "edit" ? "Edit diff" : "Write diff"}>
      {rows.length === 0 && <div className="file-diff-bubble__empty">Empty content</div>}
      {rows.map((row, i) => <div className={`file-diff-bubble__line file-diff-bubble__line--${row.type}`} key={i}>
        <span className="file-diff-bubble__line-no">{row.oldLine ?? ""}</span>
        <span className="file-diff-bubble__line-no">{row.newLine ?? ""}</span>
        <code><span className="file-diff-bubble__sign">{row.type === "added" ? "+" : "-"}</span>{row.text}</code>
      </div>)}
    </div>
  </div>
}
