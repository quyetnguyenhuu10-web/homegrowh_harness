/** Wire-neutral model catalog shape accepted by the standalone TUI picker. */
export type ModelMenuItem = {
  model_id: string
  name: string
  provider: string
  description?: string
  context_limit?: number
}

export type ModelMenuProps = {
  models: readonly ModelMenuItem[]
  selectedModelId?: string
  onSelect(model: ModelMenuItem): void
  onClose?(): void
  maxVisibleModels?: number
}
