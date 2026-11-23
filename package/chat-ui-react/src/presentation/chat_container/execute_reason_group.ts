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
export type ExecuteReasonSegment = ReasonSegment | LegacyToolSegment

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
 * equality alone. Equality only deduplicates visible status headers.
 *
 * Legacy runs return null and MUST take the original ToolGroupScroll path.
 * In mixed histories, unmatched (including legacy) rows remain in legacy
 * runs instead of being assigned to the preceding reason speculatively.
 */
export function groupExecuteReasonRows(rows: readonly ChatRenderItem[]): ExecuteReasonSegment[] | null {
  const parents = rows.filter(isExecuteReasonRow)
  if (!parents.length) return null
  const byReason = new Map<string, ReasonSegment>()
  const byParentCallId = new Map<string, ReasonSegment>()
  const seenChildRows = new Set<string>()
  const seenChildObjects = new Set<ToolRow>()

  for (const row of rows) {
    if (!isExecuteReasonRow(row)) continue
    const statusMessage = rowStatusMessage(row)
    const key = statusMessage.trim()
    let group = byReason.get(key)
    if (!group) {
      group = { kind: "reason", parent: row, parentRows: [], statusMessage, children: [] }
      byReason.set(key, group)
    }
    group.parentRows.push(row)
    if (row.callId) byParentCallId.set(row.callId, group)
  }

  // Emit legacy groups at their actual place among the first appearances
  // of distinct reasons, even if some parents precede their own children.
  const output: ExecuteReasonSegment[] = []
  const emitted = new Set<ReasonSegment>()
  for (const row of rows) {
    if (isExecuteReasonRow(row)) {
      const group = byReason.get(rowStatusMessage(row).trim())!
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
