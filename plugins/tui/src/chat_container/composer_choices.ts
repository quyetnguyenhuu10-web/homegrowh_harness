import type { ChatComposerItem, ChatComposerOption } from "./types.js"

/** Pure option resolution: independent of focus, input, state and UI lifetime. */
export function createComposerChoices(composerItems: readonly ChatComposerItem[]) {
  const resolvedOptions = (itemIndex: number, indexes: readonly number[]): readonly ChatComposerOption[] => {
    const item = composerItems[itemIndex]
    if (item.kind === "context_window") return []
    if (item.kind === "model") {
      return item.models.map((model) => ({ label: model.name, value: model.model_id }))
    }
    if (!item.dependsOn) return item.options
    const parentIndex = composerItems.findIndex((candidate) =>
      candidate.kind !== "context_window" && candidate.id === item.dependsOn!.id)
    if (parentIndex < 0) return []
    const parent = composerItems[parentIndex]
    if (parent.kind === "context_window") return []
    const parentOptions = resolvedOptions(parentIndex, indexes)
    const selectedParent = parentOptions[indexes[parentIndex] ?? 0]
    const key = String(selectedParent?.value)
    return Object.hasOwn(item.dependsOn.optionsByValue, key)
      ? item.dependsOn.optionsByValue[key] : []
  }
  const defaultIndex = (itemIndex: number, indexes: readonly number[]): number => {
    const item = composerItems[itemIndex]
    if (item.kind === "context_window") return 0
    if (!item.dependsOn) return item.selectedIndex ?? 0
    const parentIndex = composerItems.findIndex((candidate) =>
      candidate.kind !== "context_window" && candidate.id === item.dependsOn!.id)
    const parentOptions = resolvedOptions(parentIndex, indexes)
    const parentValue = parentOptions[indexes[parentIndex] ?? 0]?.value
    const defaults = item.dependsOn.selectedIndexByValue
    const key = String(parentValue)
    return defaults !== undefined && Object.hasOwn(defaults, key) ? defaults[key] : 0
  }
  const initialIndexes: number[] = []
  for (let index = 0; index < composerItems.length; index++) {
    initialIndexes.push(defaultIndex(index, initialIndexes))
  }
  return { resolvedOptions, defaultIndex, initialIndexes }
}
