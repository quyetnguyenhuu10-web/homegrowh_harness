import type { ChatComposerItem, ChatComposerOption, ChatContainerMenuData } from "./types.js"

/** Build the same menu structure as TUI from raw model/access data. */
export function menuItems(data: ChatContainerMenuData): readonly ChatComposerItem[] {
  if (data.models.length === 0) throw Error("ChatContainer models must not be empty")
  if (data.accessOptions.length === 0) throw Error("ChatContainer accessOptions must not be empty")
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
    { id: "access", label: "Access",
      selectedIndex: Math.max(0, data.accessOptions.findIndex((item) => item.id === data.activeAccessId)),
      options: data.accessOptions.map((item) => ({ label: item.id, description: item.description, value: item.id })) },
    { kind: "context_window", usageBuffer: data.contextUsageBuffer },
  ] as ChatComposerItem[]
}
