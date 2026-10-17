/** Public compatibility surface for existing TUI consumers. */
export type * from "./types.js"
export {
  createChatActivityBuffer,
  createChatContextUsageBuffer,
  createChatRenderBuffer,
} from "./buffers.public.js"
export { createChatContainer, chatContainer } from "./container.public.js"
