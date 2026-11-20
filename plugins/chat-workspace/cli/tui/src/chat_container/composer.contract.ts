import type { ChatComposerItem, ChatInputBuffer } from "./types.js"
import type { ModelMenuItem } from "../menu_model/model-menu.contract.js"

export type ChatComposerProps = {
  composerItems?: readonly ChatComposerItem[]
  placeholder?: string
  inputBuffer: ChatInputBuffer
  pinToBottom(): void
  onPageUp(): boolean
  onPageDown(): boolean
  onModelMenuChange(menu: ChatComposerModelMenuRequest | null): void
}

export type ChatComposerModelMenuRequest = {
  models: readonly ModelMenuItem[]
  selectedModelId: string
  select(modelId: string): void
  close(): void
}
