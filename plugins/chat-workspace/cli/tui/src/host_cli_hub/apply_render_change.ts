import type { MutableChatRenderBuffer, ChatRenderBufferChange } from "../chat_container/types.js"

export function applyRenderChange(
  buffer: MutableChatRenderBuffer, value: ChatRenderBufferChange,
): void {
  switch (value.type) {
    case "error_banner":
      buffer.push(value.item)
      break
    case "append":
      buffer.append(value.items, value.response)
      break
    case "prepend":
      buffer.prepend(value.items, value.response)
      break
    case "update":
      buffer.update(value.id, value.item)
      break
    case "trim_start":
      buffer.trimStart(value.count)
      break
    case "trim_end":
      buffer.trimEnd(value.count)
      break
    case "clear": buffer.clear(); break
    case "batch":
      buffer.batch(value.mutations, value.direction, value.response)
      break
  }
}

