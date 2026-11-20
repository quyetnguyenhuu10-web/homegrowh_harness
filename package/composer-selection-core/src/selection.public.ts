import type { ComposerItem, ComposerOption, ModelSelection, ValidationOptions } from './types.js'
import {invalid} from './error.js'
// The catalogue comes from the renderer's RAM snapshot. Reopening the picker
// must not rebuild every option until that catalogue actually changes.
const modelChoices = new WeakMap<readonly object[], readonly ComposerOption[]>()

/** Same invariants as TUI ChatComposer.validateComposerItems. */
export function validateComposerItems(items: readonly ComposerItem[], options: ValidationOptions = {}): void {
  const ids = new Set<string>()
  for (const item of items) {
    if (item.kind === "context_window") {
      const usage = item.usageBuffer.value()
      if (usage.used !== null && (!Number.isFinite(usage.used) || usage.used < 0)) {
        throw invalid('validate_composer', "context window current must be a non-negative finite number")
      }
      if (!Number.isFinite(usage.limit) || usage.limit <= 0) {
        throw invalid('validate_composer', "context window limit must be a non-negative finite number")
      }
      continue
    }
    if (item.id.length === 0) throw invalid('validate_composer', "composer item id must not be empty")
    if (ids.has(item.id)) throw invalid('validate_composer', `duplicate composer item id: ${item.id}`)
    if (item.kind === "model") {
      if (!options.allowEmptyModels && item.models.length === 0) throw invalid('validate_composer', 'composer model item must contain models', [{id:item.id}])
      if (new Set(item.models.map((model) => model.model_id)).size !== item.models.length) {
        throw invalid('validate_composer', `duplicate composer model id: ${item.id}`)
      }
    } else if (!item.dependsOn && item.options.length === 0) {
      throw invalid('validate_composer', `composer item must contain options: ${item.id}`)
    }
    if (item.kind !== "model" && item.dependsOn) {
      if (!ids.has(item.dependsOn.id)) {
        throw invalid('validate_composer', `dependent composer item requires an earlier select: ${item.id}`)
      }
      for (const [value, choices] of Object.entries(item.dependsOn.optionsByValue)) {
        if (!Array.isArray(choices) || choices.length === 0) {
          throw invalid('validate_composer', `dependent composer options must not be empty: ${item.id}/${value}`)
        }
        const selected = item.dependsOn.selectedIndexByValue?.[value] ?? 0
        if (!Number.isInteger(selected) || selected < 0 || selected >= choices.length) {
          throw invalid('validate_composer', `dependent composer selectedIndex is out of range: ${item.id}/${value}`)
        }
      }
    }
    ids.add(item.id)
    const selected = item.selectedIndex ?? 0
    if (!Number.isInteger(selected) || selected < 0
      || (item.kind === "model" ? (item.models.length === 0 ? selected !== 0 : selected >= item.models.length) :
        !item.dependsOn && selected >= item.options.length)) {
      throw invalid('validate_composer', `composer item selectedIndex is out of range: ${item.id}`)
    }
  }
}

export function choicesAt(items: readonly ComposerItem[], index: number, selection: readonly number[]): readonly ComposerOption[] {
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
  return Object.hasOwn(item.dependsOn.optionsByValue, String(value)) ? item.dependsOn.optionsByValue[String(value)] : []
}
export function initialSelection(items: readonly ComposerItem[]): number[] {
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
export function selectOption(items: readonly ComposerItem[], current: readonly number[], index: number, next: number,
  options: { cascade?: 'direct' | 'transitive' } = {}): number[] {
  if (!Number.isInteger(index) || index < 0 || index >= items.length || !Number.isInteger(next) || next < 0 || next >= choicesAt(items, index, current).length) return [...current]
  const selected = [...current]
  selected[index] = next
  const changed = new Set([index])
  for (let i = index + 1; i < items.length; i++) {
    const child = items[i]
    const parentIndex = child.kind !== 'context_window' && child.kind !== 'model' && child.dependsOn
      ? items.findIndex(candidate => candidate.kind !== 'context_window' && candidate.id === child.dependsOn!.id) : -1
    if (options.cascade === 'transitive' ? !changed.has(parentIndex) : parentIndex !== index) continue
    const parent = items[parentIndex]
    if (parent.kind === "context_window" || child.kind === "context_window" || child.kind === "model" || child.dependsOn?.id !== parent.id) continue
    const parentValue = choicesAt(items, parentIndex, selected)[selected[parentIndex] ?? 0]?.value
    selected[i] = child.dependsOn.selectedIndexByValue?.[String(parentValue)] ?? 0
    changed.add(i)
  }
  return selected
}
export function selectedItems(items: readonly ComposerItem[], selection: readonly number[]): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  items.forEach((item, index) => {
    if (item.kind === "context_window") return
    const option = choicesAt(items, index, selection)[selection[index] ?? 0]
    if (option) Object.defineProperty(result,item.id,{value:option.value,enumerable:true,configurable:true,writable:true})
  })
  return result
}

/** Resolve a caller-owned disk snapshot independently of old/default indexes.
 * A late extension catalog may not contain the selection yet; wait for it. */
export function restoreModelSelection(items: readonly ComposerItem[], restored: ModelSelection): number[] | null {
  const modelIndex = items.findIndex(item => item.kind === "model" && item.id === "model_id")
  const model = items[modelIndex]
  if (!model || model.kind !== "model") return null
  const choice = model.models.findIndex(item => item.model_id === restored.model_id)
  if (choice < 0) return null
  const next = selectOption(items, initialSelection(items), modelIndex, choice)
  if (restored.reasoning_effort !== undefined) {
    const reasoningIndex = items.findIndex(item => item.kind !== "context_window" && item.id === "reasoning_effort")
    const effort = choicesAt(items, reasoningIndex, next).findIndex(item => item.value === restored.reasoning_effort)
    if (effort < 0) return null
    next[reasoningIndex] = effort
  }
  return next
}
