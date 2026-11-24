import type { ChatComposerMcp } from "./types.contract.js";
import type { PromptReference, ComposerPrompt, PromptEdit } from "./composer_prompt.contract.js";


/** UTF-16 offsets match the native textarea selection API. Presentation only. */
export type { PromptReference } from "./composer_prompt.contract.js";
export type { ComposerPrompt } from "./composer_prompt.contract.js";
export type { PromptEdit } from "./composer_prompt.contract.js";
/** Structural, nonbreaking separation. Never sent to the model or clipboard. */
export const PROMPT_REFERENCE_GAP = "\u00a0"

/** Repair only structural gaps, not ordinary user text or reference labels. */
function protectReferences(prompt: ComposerPrompt, caret: number): PromptEdit {
  const chunks: string[] = [], references: PromptReference[] = []
  let cursor = 0, length = 0, shift = 0, last = ""
  const append = (text: string) => {
    if (!text) return
    chunks.push(text); length += text.length; last = text.at(-1)!
  }
  const gap = (position: number, moveCaret: boolean) => {
    append(PROMPT_REFERENCE_GAP)
    if (position < caret || position === caret && moveCaret) shift++
  }
  for (const reference of prompt.references) {
    append(prompt.text.slice(cursor, reference.start))
    if (last !== PROMPT_REFERENCE_GAP) gap(reference.start, false)
    const start = length
    append(prompt.text.slice(reference.start, reference.end))
    references.push(start === reference.start && length === reference.end
      ? reference : { ...reference, start, end: length })
    if (prompt.text[reference.end] !== PROMPT_REFERENCE_GAP) gap(reference.end, true)
    cursor = reference.end
  }
  append(prompt.text.slice(cursor))
  return { prompt: { text: chunks.join(""), references }, caret: caret + shift }
}

/** The user-facing text contract stays unchanged: spacing guards are editor-only. */
export function promptText(prompt: ComposerPrompt, start = 0, end = prompt.text.length): string {
  const gaps = new Set<number>()
  for (const reference of prompt.references) {
    if (prompt.text[reference.start - 1] === PROMPT_REFERENCE_GAP) gaps.add(reference.start - 1)
    if (prompt.text[reference.end] === PROMPT_REFERENCE_GAP) gaps.add(reference.end)
  }
  const chunks: string[] = []
  let cursor = start
  const positions = [...gaps].filter(position => position >= start && position < end).sort((a, b) => a - b)
  for (let index = 0; index < positions.length; index++) {
    const position = positions[index]!
    let after = position + 1
    while (positions[index + 1] === after) { index++; after++ }
    chunks.push(prompt.text.slice(cursor, position))
    // Preserve ordinary separation in the wire text, but never leak NBSP guards
    // or invent leading/trailing spaces when a selection contains only a tag.
    if (position > start && after < end && /\S/.test(prompt.text[position - 1]!)
      && /\S/.test(prompt.text[after]!)) chunks.push(" ")
    cursor = after
  }
  chunks.push(prompt.text.slice(cursor, end))
  return chunks.join("")
}

function referenceBounds(prompt: ComposerPrompt, reference: PromptReference) {
  return {
    start: reference.start - (prompt.text[reference.start - 1] === PROMPT_REFERENCE_GAP ? 1 : 0),
    end: reference.end + (prompt.text[reference.end] === PROMPT_REFERENCE_GAP ? 1 : 0),
  }
}

/** Carets stay outside structural gaps; a selection includes whole labels. */
export function promptSelection(prompt: ComposerPrompt, start: number, end: number) {
  for (const reference of prompt.references) {
    const bounds = referenceBounds(prompt, reference)
    if (start === end && start === reference.start) return { start: bounds.start, end: bounds.start }
    if (start === end && start === reference.end) return { start: bounds.end, end: bounds.end }
    if (start < reference.end && end > reference.start) {
      start = Math.min(start, bounds.start)
      end = Math.max(end, bounds.end)
    }
  }
  return { start, end }
}

/** Text replacement, paste, cut and mobile input all treat references atomically. */
export function applyPromptEdit(prompt: ComposerPrompt, start: number, end: number, inserted: string): PromptEdit {
  const range = promptSelection(prompt, start, end)
  start = range.start; end = range.end
  const delta = inserted.length - (end - start)
  const next = {
    text: prompt.text.slice(0, start) + inserted + prompt.text.slice(end),
    references: prompt.references.flatMap(reference => reference.end <= start ? [reference]
      : reference.start >= end ? [{ ...reference, start: reference.start + delta, end: reference.end + delta }]
        : []),
  }
  return protectReferences(next, start + inserted.length)
}

export function editPrompt(prompt: ComposerPrompt, start: number, end: number, inserted: string): ComposerPrompt {
  return applyPromptEdit(prompt, start, end, inserted).prompt
}

/** Preserve native textarea/IME input, correcting the caret only for atomic edits. */
export function inputPrompt(prompt: ComposerPrompt, text: string, caret: number): PromptEdit {
  if (text === prompt.text) return { prompt, caret }
  // The native caret disambiguates repeated letters beside a tag (e.g. typing
  // C before Code graph). A longest-prefix diff alone can drift into its label.
  const delta = text.length - prompt.text.length
  const candidateStart = delta > 0 ? caret - delta : caret
  const candidateEnd = delta > 0 ? candidateStart : caret - delta
  if (delta !== 0 && candidateStart >= 0 && candidateEnd <= prompt.text.length
    && text.slice(0, candidateStart) === prompt.text.slice(0, candidateStart)
    && text.slice(caret) === prompt.text.slice(candidateEnd)) {
    const next = applyPromptEdit(prompt, candidateStart, candidateEnd, text.slice(candidateStart, caret))
    return { prompt: next.prompt, caret: next.prompt.text === text ? caret : next.caret }
  }
  let start = 0
  while (start < text.length && start < prompt.text.length && text[start] === prompt.text[start]) start++
  let oldEnd = prompt.text.length, newEnd = text.length
  while (oldEnd > start && newEnd > start && prompt.text[oldEnd - 1] === text[newEnd - 1]) { oldEnd--; newEnd-- }
  const next = applyPromptEdit(prompt, start, oldEnd, text.slice(start, newEnd))
  return { prompt: next.prompt, caret: next.prompt.text === text ? caret : next.caret }
}

export function updatePrompt(prompt: ComposerPrompt, text: string): ComposerPrompt {
  return inputPrompt(prompt, text, text.length).prompt
}

/** Return null for ordinary deletion so the browser keeps its normal editing/undo. */
export function deletePromptReference(prompt: ComposerPrompt, start: number, end: number,
  direction: "backward" | "forward"): PromptEdit | null {
  if (start !== end) {
    return prompt.references.some(reference => start < reference.end && end > reference.start)
      ? applyPromptEdit(prompt, start, end, "") : null
  }
  const reference = prompt.references.find(item => {
    const bounds = referenceBounds(prompt, item)
    return direction === "backward" ? start > bounds.start && start <= bounds.end
      : start >= bounds.start && start < bounds.end
  })
  if (!reference) return null
  const bounds = referenceBounds(prompt, reference)
  return applyPromptEdit(prompt, bounds.start, bounds.end, "")
}

export function insertPromptReference(prompt: ComposerPrompt, server: ChatComposerMcp,
  start: number, end: number): ComposerPrompt {
  if (new Set(prompt.references.map(reference => reference.server.serverId)).size >= 16
    && !prompt.references.some(reference => reference.server.serverId === server.serverId)) return prompt
  const range = promptSelection(prompt, start, end)
  const next = editPrompt(prompt, range.start, range.end, server.name)
  const added = { start: range.start, end: range.start + server.name.length, server }
  return protectReferences({ ...next, references: [...next.references, added].sort((a, b) => a.start - b.start) }, added.end).prompt
}

/** Existing failed Send payloads carry names/IDs, not editor offsets. */
export function recoverPrompt(prompt: ComposerPrompt, text: string, servers: readonly ChatComposerMcp[]): ComposerPrompt {
  // The Send owner deduplicates by (conversationId, sendId), never by text.
  // Preserve even whitespace-only current input and search only the recovered suffix.
  const separator = prompt.text.length && text.length ? "\n\n" : ""
  let next: ComposerPrompt = { text: prompt.text + separator + text, references: [...prompt.references] }
  const suffix = prompt.text.length + separator.length
  for (const server of servers) {
    const start = next.text.indexOf(server.name, suffix)
    if (start >= 0 && !next.references.some(reference => start < reference.end && start + server.name.length > reference.start))
      next = { ...next, references: [...next.references, { start, end: start + server.name.length, server }]
        .sort((a, b) => a.start - b.start) }
    else {
      if (next.text && !/\s$/.test(next.text)) next = editPrompt(next, next.text.length, next.text.length, " ")
      next = insertPromptReference(next, server, next.text.length, next.text.length)
    }
  }
  return protectReferences(next, next.text.length).prompt
}
