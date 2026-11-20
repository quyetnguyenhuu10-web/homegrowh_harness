import { createChatRenderBuffer as createBuffer,
  createChatActivityBuffer, createChatContextUsageBuffer } from "@hh/chat-presentation-core/buffers"
import { createConversationActivityState } from "@hh/chat-presentation-core/activity"
import { createImageGenerationHandle } from "@hh/chat-presentation-core/image"
import * as selection from "@hh/composer-selection-core/selection"
import * as search from "@hh/composer-selection-core/search"
import type { ChatRenderItem, MutableChatRenderBuffer } from "@hh/chat-ui-react/types"
import { attachImageHandle } from "./presentation.js"

/** Public owner: compose independent model selection, image generation and
 * React row buffer capabilities. The private leaf only validates row identity.
 */
export { createChatActivityBuffer, createChatContextUsageBuffer, createConversationActivityState }
export const { choicesAt, initialSelection, selectOption, selectedItems, restoreModelSelection } = selection
export const { searchModels } = search
export const validateComposerItems = (items: Parameters<typeof selection.validateComposerItems>[0]): void =>
  selection.validateComposerItems(items, { allowEmptyModels: true })
export const selectionCore = { ...selection, ...search, validateComposerItems }
export const createChatRenderBuffer = (initial: readonly ChatRenderItem[] = []): MutableChatRenderBuffer => createBuffer(initial)

export function createImageHandle(buffer: MutableChatRenderBuffer, owner: string, run: string, itemId: string) {
  return attachImageHandle(createImageGenerationHandle, buffer, owner, run, itemId)
}
