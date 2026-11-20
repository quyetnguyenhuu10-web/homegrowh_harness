import { useLayoutEffect, useMemo, useRef, useState, type ComponentType } from "react"
import { wrapCoreCSS } from "@pierre/diffs"
import { PatchDiff, type BaseDiffOptions } from "@pierre/diffs/react"
import "./styles.css"
import type { DiffRow } from "./diff_view.contract.js";

/**
 * @shared-leaf-reason: Edit and Write both display replacement snippets with
 * the identical Pierre renderer, clipboard ordering, and mounted CSS lifecycle.
 * @shared-leaf-alternatives: Duplicating its state/ShadowRoot integration risks
 * divergent fallback and copied text; neither Edit nor Write owns the other.
 */

// Match md_ai's Pierre code surface. The patch is only a transport for the
// red/green snippet renderer: Edit does NOT compare two entire file versions.
const SNIPPET_OPTIONS = {
  diffStyle: "unified",
  disableFileHeader: true,
  theme: "pierre-dark-vibrant",
  themeType: "dark",
  diffIndicators: "bars",
  overflow: "scroll",
  hunkSeparators: "line-info-basic",
  lineDiffType: "word-alt",
  unsafeCSS: "[data-separator] { display: none; }",
} satisfies BaseDiffOptions

let pierreCoreSheet: CSSStyleSheet | null = null

/**
 * Pierre's custom element normally installs its base stylesheet on its ShadowRoot.
 * Bun's Desktop bundle drops that dependency's side-effect registration, leaving
 * the code layout as inline blocks: gutters occupy the whole width and push the
 * actual file contents out of the visible bubble. Install Pierre's OWN exported
 * core CSS explicitly; never replace it with handwritten approximations.
 */
function attachPierreCoreStyles(host: HTMLDivElement): void {
  const shadow = host.querySelector("diffs-container")?.shadowRoot
  if (!shadow) return
  if (shadow.adoptedStyleSheets.length > 0) return
  if (!pierreCoreSheet) {
    const sheet = new CSSStyleSheet()
    sheet.replaceSync(wrapCoreCSS(""))
    pierreCoreSheet = sheet
  }
  shadow.adoptedStyleSheets = [pierreCoreSheet]
}

/** Diff owns newline normalization for both Edit and Write presentation. */
export const lines = (value: string) => value.length === 0 ? []
  : value.replace(/\r/g, "").replace(/\n$/, "").split("\n")

export type { DiffRow } from "./diff_view.contract.js";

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

/** Pierre consumes a unified patch, but these are replacement snippets, not
 * file diffs. Force ALL old lines into one red block and ALL new lines into
 * one green block, including unchanged text. No matching/context/hunk discovery.
 */
export function snippetPatch(path: string, oldContent: string, newContent: string,
  startLine = 1): string {
  const before = lines(oldContent), after = lines(newContent)
  if (!before.length && !after.length) return ""
  const beginning = Number.isSafeInteger(startLine) ? Math.max(1, startLine) : 1
  // The patch pathname only selects syntax highlighting. The real tool path
  // remains in the bubble's own title; it is never read from this patch.
  const filename = path.replace(/\\/g, "/").replace(/[\r\n\0]/g, "") || "file"
  return [
    `--- a/${filename}`, `+++ b/${filename}`,
    `@@ -${before.length ? beginning : beginning - 1},${before.length} +${after.length ? beginning : beginning - 1},${after.length} @@`,
    ...before.map(line => `-${line}`),
    ...after.map(line => `+${line}`),
  ].join("\n") + "\n"
}

/** Copy source inputs as requested: every NEW line with '+', then every OLD line with '-'. */
export function formatDiffCopy(oldContent: string, newContent: string): string {
  return [
    ...lines(newContent).map((line) => `+ ${line}`),
    ...lines(oldContent).map((line) => `- ${line}`),
  ].join("\n")
}

export function DiffBubble({ path, oldContent, newContent, startLine = 1, context = 3, mode,
  copyText, copyFeedback, CopyIcon }: {
  path: string
  oldContent: string
  newContent: string
  startLine?: number
  context?: number
  mode: "edit" | "write"
  copyText?: (text: string) => Promise<void>
  /** Each mounted tool view owns the hook and the visual icon implementation.
   * The shared diff renderer receives their live state as ordinary ports. */
  copyFeedback: readonly [boolean, (copied: boolean) => void]
  CopyIcon: ComponentType<{ name: "check" | "copy"; size: number }>
}) {
  const [copied, setCopied] = copyFeedback
  const [copyFailed, setCopyFailed] = useState(false)
  // Readiness belongs to one exact diff: a later tool result must not reuse
  // an older version's pre-rendered code and accidentally hide the fallback.
  const [readyPatch, setReadyPatch] = useState<string | null>(null)
  const body = useRef<HTMLDivElement>(null)
  void context // Maintains existing TUI argument shape; not a diff comparison window.
  const patch = useMemo(() => snippetPatch(path, oldContent, newContent, startLine),
    [path, oldContent, newContent, startLine])
  const pierreReady = readyPatch === patch
  useLayoutEffect(() => {
    const host = body.current
    if (!patch || !host) return undefined
    attachPierreCoreStyles(host)
    const container = host.querySelector("diffs-container")
    const shadow = container?.shadowRoot
    const inspect = () => {
      if (!host.isConnected) return
      attachPierreCoreStyles(host)
      // A Pierre web component can mount its shadow and icon sprite while
      // waiting indefinitely for syntax-highlighter resources. Those nodes
      // are NOT proof of visible code. Only a rendered <pre> is.
      const rendered = shadow?.querySelector("pre")
      const expected = (lines(newContent).find(line => line.trim())
        ?? lines(oldContent).find(line => line.trim()) ?? "").trim()
      const visible = Boolean(rendered && rendered.textContent?.trim()
        && (!expected || rendered.textContent.includes(expected)))
      setReadyPatch(current => current === (visible ? patch : null) ? current
        : visible ? patch : null)
    }
    inspect()
    const observer = new MutationObserver(inspect)
    if (shadow) observer.observe(shadow, { subtree: true, childList: true, characterData: true })
    return () => observer.disconnect()
  }, [patch, oldContent, newContent])
  const added = lines(newContent).length
  const removed = lines(oldContent).length
  const copy = async () => {
    try {
      const text = formatDiffCopy(oldContent, newContent)
      if (copyText) await copyText(text)
      else {
        if (!navigator.clipboard?.writeText) throw Error("Clipboard unavailable")
        await navigator.clipboard.writeText(text)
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
        <CopyIcon name={copied ? "check" : "copy"} size={14}/>
      </button>
    </div>
    <div ref={body} className="file-diff-bubble__body" role="region" aria-label={mode === "edit" ? "Edit diff" : "Write diff"}>
      {patch && !pierreReady && <div className="file-diff-bubble__fallback" role="presentation">
        {lines(oldContent).map((line, index) => <div className="file-diff-bubble__fallback-line is-removed" key={`old:${index}`}>
          <span className="file-diff-bubble__fallback-number">{startLine + index}</span>
          <span className="file-diff-bubble__fallback-sign">−</span>
          <span className="file-diff-bubble__fallback-text">{line || " "}</span>
        </div>)}
        {lines(newContent).map((line, index) => <div className="file-diff-bubble__fallback-line is-added" key={`new:${index}`}>
          <span className="file-diff-bubble__fallback-number">{startLine + index}</span>
          <span className="file-diff-bubble__fallback-sign">+</span>
          <span className="file-diff-bubble__fallback-text">{line || " "}</span>
        </div>)}
      </div>}
      {patch ? <div className="file-diff-bubble__pierre" data-pending={!pierreReady}>
        <PatchDiff patch={patch} options={SNIPPET_OPTIONS}/>
      </div> :
        <div className="file-diff-bubble__empty">Empty content</div>}
    </div>
  </div>
}
