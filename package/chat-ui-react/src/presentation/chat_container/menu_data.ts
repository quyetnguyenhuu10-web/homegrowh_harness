import type { ChatComposerItem, ChatComposerOption, ChatContainerMenuData } from "./types.contract.js";

/** Build model + reasoning + context items only; permissions belong to caller-defined composerItems. */

/** Build model + reasoning + context items only; permissions belong to caller-defined composerItems. */
export function menuItems(data: ChatContainerMenuData): readonly ChatComposerItem[] {
  const optionsByValue = new Map<string, readonly ChatComposerOption<string>[]>()
  const selectedIndexByValue = new Map<string, number>()
  for (const model of data.models) {
    const efforts = model.reasoning_efforts ?? []
    if (efforts.length === 0) {
      if (model.reasoning_effort !== undefined) throw Error("Model default reasoning_effort has no allowed efforts")
      continue
    }
    if (efforts.some((effort) => typeof effort !== "string" || effort.length === 0)
      || new Set(efforts).size !== efforts.length) throw Error("Model reasoning_efforts must be distinct non-empty strings")
    const selected = model.reasoning_effort === undefined ? 0 : efforts.indexOf(model.reasoning_effort)
    if (selected < 0) throw Error("Model default reasoning_effort must be in reasoning_efforts")
    optionsByValue.set(model.model_id, efforts.map((effort) => ({ label: effort, value: effort })))
    selectedIndexByValue.set(model.model_id, selected)
  }
  return [
    { kind: "model", id: "model_id", label: "Model",
      selectedIndex: Math.max(0, data.models.findIndex((model) => model.model_id === data.activeModelId)), models: data.models },
    ...(optionsByValue.size === 0 ? [] : [{
      id: "reasoning_effort", label: "Reasoning", options: [],
      dependsOn: { id: "model_id", optionsByValue: Object.fromEntries(optionsByValue),
        selectedIndexByValue: Object.fromEntries(selectedIndexByValue) },
    }]),
    { kind: "context_window", usageBuffer: data.contextUsageBuffer },
  ] as ChatComposerItem[]
}
