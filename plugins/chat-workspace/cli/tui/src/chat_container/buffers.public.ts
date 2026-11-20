import { createChatRenderBuffer as createBuffer } from '@hh/chat-presentation-core'
import type {ChatRenderItem,MutableChatRenderBuffer} from './types.js'
import { createChatRenderBuffer as configureRenderBuffer } from './buffers.js'
export { createChatActivityBuffer, createChatContextUsageBuffer } from '@hh/chat-presentation-core';
/** Compose the canonical headless implementation with the TUI policy. */
export function createChatRenderBuffer(initial:readonly ChatRenderItem[]=[]):MutableChatRenderBuffer {
 return configureRenderBuffer(createBuffer,initial)
}
