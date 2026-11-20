import type { ChatRenderItem, MutableChatRenderBuffer } from "./types.js"

type CoreBufferFactory = (initial: readonly ChatRenderItem[], options: {
  reconcile: false; snapshot: "live"
}) => MutableChatRenderBuffer

/** The TUI owns one precise render-buffer policy. Public composition supplies
 * the headless SDK factory; this leaf never imports an owning Public entry. */
export function createChatRenderBuffer(
  createCoreBuffer: CoreBufferFactory, initial: readonly ChatRenderItem[] = [],
): MutableChatRenderBuffer {
  return createCoreBuffer(initial, { reconcile: false, snapshot: "live" })
}
