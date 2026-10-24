import type { ChatComposerItem } from "./types.js"
import { tuiError } from "../error.js"

/** Checks caller configuration before the composer creates interaction state. */
export function validateComposerItems(items: readonly ChatComposerItem[]): void {
  const ids = new Set<string>()
  for (const item of items) {
    if (item.kind === "context_window") {
      const usage = item.usageBuffer.value()
      if (usage.used !== null && (!Number.isFinite(usage.used) || usage.used < 0)) {
        throw tuiError("validate_composer", "context window current must be a non-negative finite number", [{ used: usage.used }])
      }
      if (!Number.isFinite(usage.limit) || usage.limit <= 0) {
        throw tuiError("validate_composer", "context window limit must be a non-negative finite number", [{ limit: usage.limit }])
      }
      continue
    }
    if (item.id.length === 0) throw tuiError("validate_composer", "composer item id must not be empty")
    if (ids.has(item.id)) throw tuiError("validate_composer", "duplicate composer item id", [{ id: item.id }])
    ids.add(item.id)
    if (item.kind === "model") {
      if (item.models.length === 0) throw tuiError("validate_composer", "composer model item must contain models", [{ id: item.id }])
      if (new Set(item.models.map((model) => model.model_id)).size !== item.models.length) {
        throw tuiError("validate_composer", "duplicate composer model id", [{ id: item.id }])
      }
    } else if (!item.dependsOn && item.options.length === 0) {
      throw tuiError("validate_composer", "composer item must contain options", [{ id: item.id }])
    }
    if (item.dependsOn) {
      if (!ids.has(item.dependsOn.id)) throw tuiError("validate_composer", "dependent composer item requires an earlier select", [{ id: item.id, dependsOn: item.dependsOn.id }])
      for (const [value, choices] of Object.entries(item.dependsOn.optionsByValue)) {
        if (!Array.isArray(choices) || choices.length === 0) {
          throw tuiError("validate_composer", "dependent composer options must not be empty", [{ id: item.id, value }])
        }
        const selected = item.dependsOn.selectedIndexByValue?.[value] ?? 0
        if (!Number.isInteger(selected) || selected < 0 || selected >= choices.length) {
          throw tuiError("validate_composer", "dependent composer selectedIndex is out of range", [{ id: item.id, value, selected }])
        }
      }
    }
    const selected = item.selectedIndex ?? 0
    if (!Number.isInteger(selected) || selected < 0
      || (!item.dependsOn && selected >= (item.kind === "model" ? item.models.length : item.options.length))) {
      throw tuiError("validate_composer", "composer item selectedIndex is out of range", [{ id: item.id, selected }])
    }
  }
}
