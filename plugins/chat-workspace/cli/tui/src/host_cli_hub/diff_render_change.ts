import type {
  ChatRenderBufferMutation, ChatRenderItem,
} from "../chat_container/types.js"

const pendingId = (item: ChatRenderItem): boolean =>
  item.type === "user" && typeof item.id === "string" && item.id.startsWith("pending-user-")

const equal = (left: ChatRenderItem, right: ChatRenderItem): boolean =>
  JSON.stringify(left) === JSON.stringify(right)

/** Pure TUI-side diff. Host keeps sending its ordinary DB/render mutations.
 * Rows already in the TUI are not appended again; local Sends remain visible
 * until their corresponding durable user row arrives from Host.
 */
export function diffRenderChange(
  visible: readonly ChatRenderItem[],
  latestHost: readonly ChatRenderItem[],
  clearPending = false,
): ChatRenderBufferMutation[] {
  const pending = clearPending ? [] : visible.filter(pendingId)
  const acknowledged = new Set<string>()
  for (const row of latestHost) {
    if (row.type !== "user" || !row.inputId) continue
    const local = pending.find(item => item.type === "user" && item.inputId === row.inputId)
    if (local?.id) acknowledged.add(local.id)
  }

  // Repeated Host append must not create duplicate row IDs. Host's update(id)
  // targets the first occurrence, so the first row stays authoritative even
  // when a stale duplicate arrives afterwards (critical for PTY streams).
  const durable: ChatRenderItem[] = []
  const indexes = new Map<string, number>()
  for (const row of latestHost) {
    if (row.id === undefined) { durable.push(row); continue }
    const index = indexes.get(row.id)
    if (index === undefined) {
      indexes.set(row.id, durable.length)
      durable.push(row)
    }
  }
  const target = [...durable, ...pending.filter(item => !acknowledged.has(item.id!))]

  // Common case for terminal PTY frames and in-place tool updates.
  if (visible.length === target.length
    && visible.every((item, i) => item.id !== undefined && item.id === target[i]?.id)) {
    return visible.flatMap((item, i): ChatRenderBufferMutation[] => item.id !== undefined && !equal(item, target[i])
      ? [{ type: "update", id: item.id, item: target[i] }] : [])
  }

  // Find a stable contiguous overlap to avoid clearing/rebuilding all rows.
  const identity = (item: ChatRenderItem): string | undefined =>
    item.type === "user" && item.inputId ? `input:${item.inputId}`
      : item.id === undefined ? undefined : `row:${item.id}`
  const positions = new Map(target.flatMap((item, index) => {
    const key = identity(item)
    return key === undefined ? [] : [[key, index] as const]
  }))
  let start = 0, offset = 0, overlap = 0
  for (let i = 0; i < visible.length; i++) {
    const key = visible[i] === undefined ? undefined : identity(visible[i])
    const j = key === undefined ? undefined : positions.get(key)
    if (j === undefined) continue
    let length = 0
    while (i + length < visible.length && j + length < target.length
      && identity(visible[i + length]) === identity(target[j + length])) length++
    if (length > overlap) { start = i; offset = j; overlap = length }
  }
  if (!overlap) return [
    ...(visible.length ? [{ type: "trim_start" as const, count: visible.length }] : []),
    ...(target.length ? [{ type: "append" as const, items: target }] : []),
  ]

  const mutations: ChatRenderBufferMutation[] = []
  if (start) mutations.push({ type: "trim_start", count: start })
  const removedTail = visible.length - start - overlap
  if (removedTail) mutations.push({ type: "trim_end", count: removedTail })
  if (offset) mutations.push({ type: "prepend", items: target.slice(0, offset) })
  for (let i = 0; i < overlap; i++) {
    const before = visible[start + i]
    const after = target[offset + i]
    if (!equal(before, after) && before.id)
      mutations.push({ type: "update", id: before.id, item: after })
  }
  if (offset + overlap < target.length)
    mutations.push({ type: "append", items: target.slice(offset + overlap) })
  return mutations
}
