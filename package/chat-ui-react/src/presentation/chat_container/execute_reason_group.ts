import type { ChatRenderItem } from "./types.contract.js"

type ToolRow = Extract<ChatRenderItem, { type: "tool" }>

export type ReasonSegment = {
  kind: "reason"
  /** The first parent row owns the visible header and stable DOM identity. */
  parent: ToolRow
  parentRows: ToolRow[]
  statusMessage: string
  children: ToolRow[]
}
export type LegacyToolSegment = { kind: "legacy"; children: ToolRow[] }
export type ErrorSegment = { kind: "error"; row: Extract<ChatRenderItem, { type: "error" }> }
export type SessionControlSegment = { kind: "control"; row: ToolRow }
export type ExecuteReasonSegment = ReasonSegment | LegacyToolSegment | ErrorSegment | SessionControlSegment

export function isSessionControlRow(row: ChatRenderItem): row is ToolRow & { name: "cancel" | "retry" | "summary" } {
  return row.type === "tool" && (row.name === "cancel" || row.name === "retry" || row.name === "summary")
}

export function isExecuteReasonRow(row: ChatRenderItem): row is ToolRow & {
  name: "execute_reason"; payload: { statusMessage?: string; reason?: string }
} {
  return row.type === "tool" && row.name === "execute_reason"
    && !!rowStatusMessage(row).trim()
}

/** Previously persisted renderer rows may still use payload.reason.
 * New rows always have statusMessage; never manufacture status from children. */
function rowStatusMessage(row: ToolRow): string {
  const payload = row.payload as { statusMessage?: unknown; reason?: unknown }
  if (typeof payload.statusMessage === "string") return payload.statusMessage
  return typeof payload.reason === "string" ? payload.reason : ""
}

/** Presentation-only grouping of a *single consecutive tool run*.
 * Tool parent/child correlation uses canonical call IDs, never status
 * equality alone. Equality only deduplicates consecutive status headers.
 *
 * Legacy runs return null and MUST take the original ToolGroupScroll path.
 * In mixed histories, unmatched (including legacy) rows remain in legacy
 * runs instead of being assigned to the preceding reason speculatively.
 */
export function groupExecuteReasonRows(rows: readonly ChatRenderItem[]): ExecuteReasonSegment[] | null {
  if (rows.some(row => row.type === "error" || isSessionControlRow(row))) {
    // A status event is a chronological boundary: equal status text on opposite
    // sides must not merge and move later tools ahead of the error.
    const result: ExecuteReasonSegment[] = []
    let pending: ToolRow[] = []
    const flush = () => {
      if (pending.length) result.push(...(groupExecuteReasonRows(pending)
        ?? [{ kind: "legacy", children: pending }]))
      pending = []
    }
    for (const row of rows) {
      if (row.type === "error") {
        flush()
        result.push({ kind: "error", row })
      } else if (isSessionControlRow(row)) {
        flush()
        result.push({ kind: "control", row })
      } else if (row.type === "tool") pending.push(row)
    }
    flush()
    return result
  }
  const parents = rows.filter(isExecuteReasonRow)
  if (!parents.length) return null
  const byParentRow = new Map<ToolRow, ReasonSegment>()
  const byParentCallId = new Map<string, ReasonSegment>()
  const seenChildRows = new Set<string>()
  const seenChildObjects = new Set<ToolRow>()

  let previousGroup: ReasonSegment | undefined
  for (const row of rows) {
    if (row.type !== "tool" || row.name !== "execute_reason") continue
    if (!isExecuteReasonRow(row)) {
      previousGroup = undefined
      continue
    }
    const statusMessage = rowStatusMessage(row)
    const key = statusMessage.trim()
    // Replayed parent snapshots retain their original ownership. A distinct
    // Execute with an intervening status never joins an earlier branch.
    const existing = row.callId ? byParentCallId.get(row.callId) : byParentRow.get(row)
    let group = existing ?? (previousGroup?.statusMessage.trim() === key ? previousGroup : undefined)
    if (!group) {
      group = { kind: "reason", parent: row, parentRows: [], statusMessage, children: [] }
    }
    if (!existing) previousGroup = group
    byParentRow.set(row, group)
    group.parentRows.push(row)
    if (row.callId) byParentCallId.set(row.callId, group)
  }

  // Emit legacy groups at their actual place among the first appearances
  // of consecutive reason branches, even if some parents precede their own children.
  const output: ExecuteReasonSegment[] = []
  const emitted = new Set<ReasonSegment>()
  for (const row of rows) {
    if (isExecuteReasonRow(row)) {
      const group = byParentRow.get(row)!
      if (!emitted.has(group)) { output.push(group); emitted.add(group) }
      continue
    }
    if (row.type !== "tool") continue
    const marker = row.callId?.lastIndexOf("/child/") ?? -1
    const group = marker < 1 ? undefined : byParentCallId.get(row.callId!.slice(0, marker))
    if (group) {
      const key = row.id
      if (key ? seenChildRows.has(key) : seenChildObjects.has(row)) continue
      if (key) seenChildRows.add(key)
      else seenChildObjects.add(row)
      group.children.push(row)
    } else {
      const previous = output.at(-1)
      if (previous?.kind === "legacy") previous.children.push(row)
      else output.push({ kind: "legacy", children: [row] })
    }
  }
  // An Execute rejected by Native before its first child is not a tool group.
  // Do not leave an orphan Goal/header/rail in historical transcripts. Live
  // reason groups appear as soon as their first native child is projected,
  // exactly as in the fixture-driven streaming demo.
  return output.filter(segment => segment.kind !== "reason" || segment.children.length > 0)
}
