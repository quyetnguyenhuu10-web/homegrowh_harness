import type { ChatRenderBufferMutation, ChatRenderItem } from "./ui-contract.js"

type RenderEntry = {
  row_position: bigint
  item: ChatRenderItem
}

function rowFromRenderItem(item: ChatRenderItem): bigint | null {
  if (typeof item.id !== "string" || !item.id.startsWith("db-row-")) return null
  try {
    return BigInt(item.id.slice("db-row-".length))
  } catch {
    return null
  }
}

export function currentRenderEntries(items: readonly ChatRenderItem[]): RenderEntry[] {
  return items.flatMap((item) => {
    const row = rowFromRenderItem(item)
    return row === null ? [] : [{ row_position: row, item }]
  })
}

export function sameRenderItem(left: ChatRenderItem, right: ChatRenderItem): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

// Pure reconciliation: the Public caller owns the render buffer and applies
// the mutations after fetching the target window.
export function restoreMutations(
  current: readonly RenderEntry[],
  target: readonly RenderEntry[],
): ChatRenderBufferMutation[] {
  if (current.length === 0) {
    return [{ type: "append", items: target.map((entry) => entry.item) }]
  }

  let overlapStart = -1
  if (target.length > 0) {
    overlapStart = current.findIndex((entry) => entry.row_position === target[0]!.row_position)
    if (overlapStart >= 0) {
      const overlapLength = Math.min(current.length - overlapStart, target.length)
      for (let index = 0; index < overlapLength; index += 1) {
        if (current[overlapStart + index]!.row_position !== target[index]!.row_position) {
          overlapStart = -1
          break
        }
      }
    }
  }

  const mutations: ChatRenderBufferMutation[] = []
  if (overlapStart >= 0) {
    if (overlapStart > 0) mutations.push({ type: "trim_start", count: overlapStart })
    const overlapLength = Math.min(current.length - overlapStart, target.length)
    for (let index = 0; index < overlapLength; index += 1) {
      const before = current[overlapStart + index]!
      const after = target[index]!
      if (!sameRenderItem(before.item, after.item) && typeof after.item.id === "string") {
        mutations.push({ type: "update", id: after.item.id, item: after.item })
      }
    }
    const appended = target.slice(overlapLength)
    if (appended.length > 0) {
      mutations.push({ type: "append", items: appended.map((entry) => entry.item) })
    }
  } else {
    mutations.push({ type: "trim_start", count: current.length })
    if (target.length > 0) {
      mutations.push({ type: "append", items: target.map((entry) => entry.item) })
    }
  }
  return mutations
}
