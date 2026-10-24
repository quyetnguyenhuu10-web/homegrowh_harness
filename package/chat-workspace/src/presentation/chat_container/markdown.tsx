import MarkdownIt from "markdown-it"
import ins from "markdown-it-ins"
import taskLists from "markdown-it-task-lists"
import type { MouseEvent } from "react"

/** One parser for both the public API and the visible chat transcript.
 * Raw model HTML is intentionally disabled; only Markdown syntax is rendered.
 */
const markdown = new MarkdownIt({
  html: false,
  linkify: true,
  breaks: false,
  typographer: false,
}).use(ins).use(taskLists, { enabled: false, label: false })

markdown.renderer.rules.link_open = (tokens, index, options, _env, self) => {
  tokens[index]?.attrSet("target", "_blank")
  tokens[index]?.attrSet("rel", "noopener noreferrer")
  return self.renderToken(tokens, index, options)
}

markdown.renderer.rules.image = (tokens, index, options, env, self) => {
  tokens[index]?.attrSet("loading", "lazy")
  return self.renderToken(tokens, index, options)
}

// Code stays in the safe, escaped markdown-it <pre><code> output. The fixed
// toolbar is also HTML, so streaming and history use exactly the same markup.
const codeToolbar = `<div class="markdown-codeblock__toolbar"><button type="button"
  class="markdown-codeblock__copy" title="Copy code" aria-label="Copy code">
  <svg class="markdown-codeblock__icon--copy" width="14" height="14" viewBox="0 0 24 24"
    fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"
    stroke-linejoin="round" aria-hidden="true"><rect width="14" height="14" x="8" y="8" rx="2" ry="2"/>
    <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/></svg>
  <svg class="markdown-codeblock__icon--check" width="14" height="14" viewBox="0 0 24 24"
    fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"
    stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>
</button></div>`
const codeBlock = (html: string) => `<div class="markdown-codeblock">${codeToolbar}${html}</div>`
for (const rule of ["fence", "code_block"] as const) {
  const original = markdown.renderer.rules[rule]
  if (original) markdown.renderer.rules[rule] = (tokens, index, options, env, self) =>
    codeBlock(original(tokens, index, options, env, self))
}

/** Copy remains caller-owned. Only confirmed clipboard success shows the check. */
export async function copyMarkdownCode(button: HTMLButtonElement, copyText?: (text: string) => Promise<void>): Promise<void> {
  const code = button.closest(".markdown-codeblock")?.querySelector("pre code")
  if (!code || button.disabled) return
  button.disabled = true
  try {
    const text = (code.textContent ?? "").replace(/\n$/, "")
    if (copyText) await copyText(text)
    else {
      if (!navigator.clipboard?.writeText) throw Error("Clipboard unavailable")
      await navigator.clipboard.writeText(text)
    }
    button.classList.add("is-copied")
    button.title = "Copied"
    button.setAttribute("aria-label", "Copied")
  } catch {
    button.classList.remove("is-copied")
    button.title = "Clipboard unavailable"
    button.setAttribute("aria-label", "Clipboard unavailable")
  } finally {
    button.disabled = false
  }
}

export function markdownCodeCopyClick(event: MouseEvent<HTMLDivElement>, copyText?: (text: string) => Promise<void>): void {
  if (!(event.target instanceof Element)) return
  const button = event.target.closest<HTMLButtonElement>(".markdown-codeblock__copy")
  if (button && event.currentTarget.contains(button)) void copyMarkdownCode(button, copyText)
}

/** Convert the current Markdown text/token chunk into safe HTML. */
export function markdownTokenToHtml(token: string): string {
  return markdown.render(token)
}

/** A top-level fenced code block whose close delimiter has a complete EOL.
 * Offsets are UTF-16 indices into the ORIGINAL input, not normalized Markdown.
 */
export type StableMarkdownFence = {
  start: number
  end: number
  startLine: number
  endLine: number
  markup: string
  content: string
  html: string
}

/** Return only independently stable, top-level fenced code blocks.
 *
 * We deliberately let markdown-it decide what is a fence (after applying
 * tables, headings, blockquotes, lists, HTML rules and the task-list plugin).
 * token.map by itself is NOT a closure proof: an unterminated fence also has
 * a map. We additionally check the physical closing delimiter, exact marker
 * character, minimum width, <=3 leading spaces, and the terminating LF.
 *
 * Nested fences, indented code, CR-only line endings and unfinished closers
 * are conservative fallbacks: the normal full Markdown renderer handles them.
 * This certifies code block contents, NOT the stability of earlier HTML such
 * as reference links or list wrappers (which can change after later input).
 */
function lineStarts(source: string): number[] {
  const starts = [0]
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) starts.push(i + 1)
  }
  return starts
}

function stableFencesFromTokens(
  source: string, starts: readonly number[], tokens: ReturnType<typeof markdown.parse>,
): StableMarkdownFence[] {
  const stable: StableMarkdownFence[] = []
  for (const token of tokens) {
    if (token.type !== "fence" || token.level !== 0 || token.map === null) continue
    const [startLine, endLine] = token.map
    const start = starts[startLine]
    const end = starts[endLine]
    // A single-line `fence` token at EOF is an *unclosed opening*, even if
    // that opening has a newline. The close must be a DIFFERENT line.
    if (start === undefined || end === undefined || endLine - startLine < 2) continue
    // The end must be a complete, newline-terminated delimiter line.
    if (source.charCodeAt(end - 1) !== 10) continue
    const opening = token.markup
    const marker = opening[0]
    if ((marker !== "`" && marker !== "~") || opening.length < 3
      || ![...opening].every(char => char === marker)) continue
    const closingLine = source.slice(starts[endLine - 1], end - 1).replace(/\r$/, "")
    const close = /^ {0,3}([`~]{3,})[ \t]*$/.exec(closingLine)
    if (!close || close[1]!.length < opening.length
      || ![...close[1]!].every(char => char === marker)) continue
    stable.push({ start, end, startLine, endLine, markup: opening,
      content: token.content,
      html: markdown.renderer.render([token], markdown.options, {}),
    })
  }
  return stable
}

export function stableMarkdownFences(source: string): readonly StableMarkdownFence[] {
  // markdown-it normalizes standalone CR to LF; then token.map would no
  // longer align with byte/character offsets in the original source.
  if (/\r(?!\n)/.test(source)) return []
  return stableFencesFromTokens(source, lineStarts(source), markdown.parse(source, {}))
}

/** A snapshot of one top-level markdown-it block. The HTML is rendered from
 * the same parsed tokens and reference environment as the full document.
 * Unlike certified fences, lists/checklists and paragraphs may need updating
 * when later tokens change their interpretation.
 */
export type MarkdownBlock = {
  id: string
  kind: "paragraph" | "heading" | "list" | "table" | "blockquote" | "code" | "rule"
  start: number
  end: number
  html: string
  marks: readonly ("bold" | "italic" | "underline" | "strike" | "checkbox" | "inline_code")[]
  /** Only closed, top-level fenced code has an append-stability certificate. */
  certified: boolean
}

/** All common Markdown blocks, including GFM task lists and ++underline++.
 * This is a snapshot API, not a promise that list/paragraph HTML can never
 * change. Streaming consumers must diff the HTML each time.
 */
export function markdownRenderBlocks(source: string): readonly MarkdownBlock[] {
  // markdown-it treats bare CR as a newline; token.map is then incompatible
  // with original-source LF offsets. Fall back to a single re-renderable row.
  if (/\r(?!\n)/.test(source)) {
    return [{ id: "markdown-block-0", kind: "paragraph", start: 0, end: source.length,
      html: markdownTokenToHtml(source), marks: [], certified: false }]
  }
  const starts = lineStarts(source)
  const environment = {}
  const tokens = markdown.parse(source, environment)
  const certified = new Set(stableFencesFromTokens(source, starts, tokens)
    .map(fence => `${fence.start}:${fence.end}`))
  const blocks: MarkdownBlock[] = []
  for (let index = 0; index < tokens.length;) {
    const first = tokens[index]!
    let endIndex = index
    if (first.nesting === 1) {
      let nesting = 1
      while (nesting > 0 && ++endIndex < tokens.length) nesting += tokens[endIndex]!.nesting
      if (nesting !== 0) break
    }
    const map = first.map
    const start = map === null ? undefined : starts[map[0]]
    // token.map may point to the EOF of an unfinished physical line. There
    // is no LF entry for that virtual end; preserve source.length instead.
    const end = map === null ? undefined
      : starts[map[1]] ?? (map[1] === starts.length ? source.length : undefined)
    if (start !== undefined && end !== undefined) {
      const span = tokens.slice(index, endIndex + 1)
      const html = markdown.renderer.render(span, markdown.options, environment)
      const marks = new Set<MarkdownBlock["marks"][number]>()
      for (const token of span) {
        for (const child of token.children ?? []) {
          switch (child.type) {
            case "strong_open": marks.add("bold"); break
            case "em_open": marks.add("italic"); break
            case "ins_open": marks.add("underline"); break
            case "s_open": marks.add("strike"); break
            case "code_inline": marks.add("inline_code"); break
            case "html_inline":
              if (child.content.includes('class="task-list-item-checkbox"')) marks.add("checkbox")
              break
          }
        }
      }
      const kind: MarkdownBlock["kind"] = first.type === "paragraph_open" ? "paragraph"
        : first.type === "heading_open" ? "heading"
          : first.type === "bullet_list_open" || first.type === "ordered_list_open" ? "list"
            : first.type === "table_open" ? "table"
              : first.type === "blockquote_open" ? "blockquote"
                : first.type === "hr" ? "rule" : "code"
      blocks.push({ id: `markdown-block-${start}`, kind, start, end, html, marks: [...marks],
        certified: first.type === "fence" && certified.has(`${start}:${end}`) })
    }
    index = endIndex + 1
  }
  return blocks
}

export type MarkdownBlockChange =
  | { type: "insert" | "update"; block: MarkdownBlock }
  | { type: "remove"; id: string }

/** Diff against a previously emitted snapshot. Unchanged HTML receives NO
 * DOM mutation; this remains correct even if a later reference definition
 * modifies the HTML of a previously completed list or paragraph.
 */
export function diffMarkdownBlocks(
  before: readonly MarkdownBlock[], after: readonly MarkdownBlock[],
): readonly MarkdownBlockChange[] {
  const previous = new Map(before.map(block => [block.id, block]))
  const next = new Set(after.map(block => block.id))
  return [
    ...before.filter(block => !next.has(block.id)).map(block => ({ type: "remove" as const, id: block.id })),
    ...after.flatMap((block): MarkdownBlockChange[] => {
      const old = previous.get(block.id)
      return old === undefined ? [{ type: "insert", block }]
        : old.html !== block.html || old.kind !== block.kind
          ? [{ type: "update", block }] : []
    }),
  ]
}

/** Incremental input / DOM-diff API: parse the accumulated Markdown, then
 * return only changed block HTML plus the current ordered IDs. The caller
 * retains untouched DOM nodes and reorders them by `order` if necessary.
 */
export function createMarkdownBlockPipeline() {
  let source = ""
  let current: readonly MarkdownBlock[] = []
  return {
    push(token: string) {
      source += token
      const next = markdownRenderBlocks(source)
      const mutations = diffMarkdownBlocks(current, next)
      current = next
      return { mutations, order: next.map(block => block.id) }
    },
    blocks(): readonly MarkdownBlock[] { return current },
    reset(): void { source = ""; current = [] },
  }
}

/** Model streaming: append a text token and receive the complete HTML snapshot.
 * The caller owns the pipeline lifecycle; a new instance starts a new message.
 */
export function createMarkdownPipeline() {
  let content = ""
  return {
    push(token: string): string {
      content += token
      return markdownTokenToHtml(content)
    },
    value(): string { return markdownTokenToHtml(content) },
    reset(): void { content = "" },
  }
}

/** Chat UI uses the very same conversion API exposed to callers. */
export function renderMarkdown(content: string, copyText?: (text: string) => Promise<void>) {
  // This HTML comes exclusively from the HTML-disabled Markdown parser above.
  return <div className="markdown" onClick={event => markdownCodeCopyClick(event, copyText)}
    dangerouslySetInnerHTML={{ __html: markdownTokenToHtml(content) }}/>
}
