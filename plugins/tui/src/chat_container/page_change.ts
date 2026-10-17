import type {
  ChatPageDirection,
  ChatRenderBufferChange,
  ChatRenderBufferMutation,
  ChatRenderItem,
} from "./types.js"

/** Interprets page mutations without observing viewport or owning pagination state. */
function batchMutation(
  change: ChatRenderBufferChange,
  type: ChatRenderBufferMutation["type"],
): ChatRenderBufferMutation | undefined {
  if (change.type !== "batch") return undefined
  return change.mutations.find((mutation) => mutation.type === type)
}

export function prependItems(change: ChatRenderBufferChange): readonly ChatRenderItem[] {
  if (change.type === "prepend") return change.items
  const mutation = batchMutation(change, "prepend")
  return mutation?.type === "prepend" ? mutation.items : []
}

export function trimStartCount(change: ChatRenderBufferChange): number {
  if (change.type === "trim_start") return change.count
  const mutation = batchMutation(change, "trim_start")
  return mutation?.type === "trim_start" ? mutation.count : 0
}

export function pageDirection(change: ChatRenderBufferChange): ChatPageDirection | null {
  if (change.type === "batch") return change.direction ?? null
  if (change.type === "prepend" && change.response !== undefined) return "older"
  if (change.type === "append" && change.response !== undefined) return "newer"
  return null
}
