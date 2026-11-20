/** Type-only operations contract: the caller implements selection behavior.
 * Keep this independent from the ChatContainer options that consume it. */
export type ComposerSelectionOperations<Item, Option, ModelSelection, ModelItem> = {
  validateComposerItems(items: readonly Item[]): void
  choicesAt(items: readonly Item[], index: number, selection: readonly number[]): readonly Option[]
  initialSelection(items: readonly Item[]): number[]
  selectOption(items: readonly Item[], current: readonly number[], index: number, next: number): number[]
  selectedItems(items: readonly Item[], selection: readonly number[]): Record<string, unknown>
  restoreModelSelection(items: readonly Item[], restored: ModelSelection): number[] | null
  searchModels(models: readonly ModelItem[], text: string): ModelItem[]
}
