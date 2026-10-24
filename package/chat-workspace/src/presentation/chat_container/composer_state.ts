import type { ChatComposerItem, ChatComposerOption } from "./types.js"

// The catalogue comes from the renderer's RAM snapshot. Reopening the picker
// must not rebuild every option until that catalogue actually changes.
const modelChoices = new WeakMap<readonly object[], readonly ChatComposerOption[]>()

/** Same invariants as TUI ChatComposer.validateComposerItems. */
export function validateComposerItems(items: readonly ChatComposerItem[]): void {
  const ids = new Set<string>()
  let permissionItems = 0
  for (const item of items) {
    if (item.kind === "context_window") {
      const usage = item.usageBuffer.value()
      if (usage.used !== null && (!Number.isFinite(usage.used) || usage.used < 0)) {
        throw Error("context window current must be a non-negative finite number")
      }
      if (!Number.isFinite(usage.limit) || usage.limit <= 0) {
        throw Error("context window limit must be a non-negative finite number")
      }
      continue
    }
    if (item.id.length === 0) throw Error("composer item id must not be empty")
    if (ids.has(item.id)) throw Error(`duplicate composer item id: ${item.id}`)
    ids.add(item.id)
    if (item.kind !== "model" && item.placement === "permission" && ++permissionItems > 3)
      throw Error("Only three permission composer items are supported")
    if (item.kind === "model") {
      if (new Set(item.models.map((model) => model.model_id)).size !== item.models.length) {
        throw Error(`duplicate composer model id: ${item.id}`)
      }
    } else if (!item.dependsOn && item.options.length === 0) {
      throw Error(`composer item must contain options: ${item.id}`)
    }
    if (item.kind !== "model" && item.dependsOn) {
      if (!ids.has(item.dependsOn.id)) {
        throw Error(`dependent composer item requires an earlier select: ${item.id}`)
      }
      for (const [value, choices] of Object.entries(item.dependsOn.optionsByValue)) {
        if (!Array.isArray(choices) || choices.length === 0) {
          throw Error(`dependent composer options must not be empty: ${item.id}/${value}`)
        }
        const selected = item.dependsOn.selectedIndexByValue?.[value] ?? 0
        if (!Number.isInteger(selected) || selected < 0 || selected >= choices.length) {
          throw Error(`dependent composer selectedIndex is out of range: ${item.id}/${value}`)
        }
      }
    }
    const selected = item.selectedIndex ?? 0
    if (!Number.isInteger(selected) || selected < 0
      || (item.kind === "model" ? (item.models.length === 0 ? selected !== 0 : selected >= item.models.length) :
        !item.dependsOn && selected >= item.options.length)) {
      throw Error(`composer item selectedIndex is out of range: ${item.id}`)
    }
  }
}

export function choicesAt(items: readonly ChatComposerItem[], index: number, selection: readonly number[]): readonly ChatComposerOption[] {
  const item = items[index]
  if (!item || item.kind === "context_window") return []
  if (item.kind === "model") {
    let choices = modelChoices.get(item.models)
    if (!choices) {
      choices = item.models.map(m => ({ label: m.name, description: m.provider, value: m.model_id }))
      modelChoices.set(item.models, choices)
    }
    return choices
  }
  if (!item.dependsOn) return item.options
  const parent = items.findIndex((candidate) => candidate.kind !== "context_window" && candidate.id === item.dependsOn!.id)
  if (parent < 0 || parent >= index) return []
  const value = choicesAt(items, parent, selection)[selection[parent] ?? 0]?.value
  return item.dependsOn.optionsByValue[String(value)] ?? []
}
export function initialSelection(items: readonly ChatComposerItem[]): number[] {
  const indexes: number[] = []
  items.forEach((item, index) => {
    let selected = item.kind === "context_window" ? 0 : item.selectedIndex ?? 0
    if (item.kind !== "context_window" && item.kind !== "model" && item.dependsOn) {
      const parent = items.findIndex((candidate) => candidate.kind !== "context_window" && candidate.id === item.dependsOn!.id)
      const parentValue = parent >= 0 ? choicesAt(items, parent, indexes)[indexes[parent] ?? 0]?.value : undefined
      selected = item.dependsOn.selectedIndexByValue?.[String(parentValue)] ?? 0
    }
    const choices = choicesAt(items, index, indexes)
    indexes.push(selected >= 0 && selected < choices.length ? selected : 0)
  })
  return indexes
}
export function selectOption(items: readonly ChatComposerItem[], current: readonly number[], index: number, next: number): number[] {
  if (next < 0 || next >= choicesAt(items, index, current).length) return [...current]
  const selected = [...current]
  selected[index] = next
  for (let i = index + 1; i < items.length; i++) {
    const child = items[i]
    const parent = items[index]
    if (parent.kind === "context_window" || child.kind === "context_window" || child.kind === "model" || child.dependsOn?.id !== parent.id) continue
    const parentValue = choicesAt(items, index, selected)[next]?.value
    selected[i] = child.dependsOn.selectedIndexByValue?.[String(parentValue)] ?? 0
  }
  return selected
}
export function selectedItems(items: readonly ChatComposerItem[], selection: readonly number[]): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  items.forEach((item, index) => {
    if (item.kind === "context_window") return
    const option = choicesAt(items, index, selection)[selection[index] ?? 0]
    if (option) result[item.id] = option.value
  })
  return result
}
