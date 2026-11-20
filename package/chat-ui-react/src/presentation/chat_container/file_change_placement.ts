import type { ChatRenderItem } from "./types.contract.js";

/** Pure presentation ordering over the single render buffer.
 * A late Undo/DB update must not move an older Send's diff to the newest Send.
 * A Session duration is the final footer of its loop, AFTER its last tool,
 * intervening user input and file-changes card, irrespective of arrival order.
 * The original buffer identity and row payload are never changed.
 */
export function placeFileChanges(rows: readonly ChatRenderItem[]): ChatRenderItem[] {
  const durations = rows.flatMap((row, index) =>
    row.type === "session_duration" ? [{ row, index }] : [])
  const ordinary = rows.filter(row => row.type !== "session_duration")
  const changes = ordinary.flatMap((row, index) =>
    row.type === "file_changes" ? [{ row, index }] : [])
  if (!changes.length && !durations.length) return [...rows]
  const base = ordinary.filter(row => row.type !== "file_changes")
  const entries = changes.map(({ row, index }) => {
    const sendId = row.sendId
    let lastRunRow = -1
    for (let i = 0; i < base.length; i++)
      if (base[i]!.sendId === sendId || base[i]!.activeSessionId === sendId)
        lastRunRow = i
    if (lastRunRow >= 0) return { row, position: lastRunRow + 1, index }
    const start = base.findIndex(item => item.type === "user"
      && (item.inputId === sendId || item.id === sendId))
    if (start < 0) {
      // A paged window need not contain its Send's user row. Retain its
      // original relative event position, not a guessed current session.
      const position = ordinary.slice(0, index).filter(item => item.type !== "file_changes").length
      return { row, position, index }
    }
    let position = base.length
    for (let next = start + 1; next < base.length; next++) {
      const item = base[next]!
      if (item.type === "user" && item.activeSessionId !== sendId) {
        position = next
        break
      }
    }
    return { row, position, index }
  })
  entries.sort((a, b) => a.position - b.position || a.index - b.index)
  const result: ChatRenderItem[] = []
  let cursor = 0
  for (let i = 0; i <= base.length; i++) {
    while (cursor < entries.length && entries[cursor]!.position === i)
      result.push(entries[cursor++]!.row)
    if (i < base.length) result.push(base[i]!)
  }
  // Move each duration only within its own native Send. In a paged window
  // whose user row has already scrolled out, retain the next/previous source
  // row as its anchor rather than borrowing a newer Send's identity.
  for (const { row, index } of durations) {
    let lastOwner = -1
    for (let i = 0; i < result.length; i++) {
      const candidate = result[i]!
      if (candidate.sendId === row.sendId || candidate.activeSessionId === row.sendId
        || candidate.type === "user"
        && (candidate.inputId === row.sendId || candidate.id === row.sendId))
        lastOwner = i
    }
    const preceding = [...rows.slice(0, index)].reverse()
      .find(item => item.type !== "session_duration")
    const previous = preceding === undefined ? -1 : result.indexOf(preceding)
    const anchor = Math.max(lastOwner, previous)
    if (anchor >= 0) {
      result.splice(anchor + 1, 0, row)
      continue
    }
    const following = rows.slice(index + 1).find(item => item.type !== "session_duration")
    const next = following === undefined ? -1 : result.indexOf(following)
    if (next >= 0) result.splice(next, 0, row)
    else result.push(row)
  }
  return result
}
