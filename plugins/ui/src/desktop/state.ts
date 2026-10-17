import { createChatRenderBuffer } from "../chat_container/buffers.js"
import { createConversationActivityState } from "../navigation/activity.public.js"
import { createConversationNavigationState } from "../navigation/state.public.js"
import type { ChatRenderBufferMutation, ChatRenderItem, MutableChatRenderBuffer } from "../chat_container/types.js"
import { object, error, type HostEvent, type ChatRenderBufferChange } from "../../../../package/desktop_protocol/src/protocol.public.js"

/** Decode the wire at the UI boundary; Host never imports renderer types. */
function uiRow(value: unknown): value is ChatRenderItem {
  return object(value) && typeof value.id === "string" && (value.type === "tool"
    ? typeof value.name === "string" && object(value.payload)
    : (value.type === "user" || value.type === "reply" || value.type === "thinking") && typeof value.content === "string")
}
function uiRows(values: readonly unknown[]): readonly ChatRenderItem[] {
  if (!values.every(uiRow)) throw error("render", "Invalid UI render row")
  return values
}
function mutation(value: Exclude<ChatRenderBufferChange, { type: "batch" | "error_banner" }>): ChatRenderBufferMutation {
  if (value.type === "append" || value.type === "prepend") return { ...value, items: uiRows(value.items) }
  if (value.type === "update") {
    if (!uiRow(value.item)) throw error("render", "Invalid UI row update")
    return { ...value, item: value.item }
  }
  if (value.type === "clear") return { type: "clear" }
  if (value.type === "trim_start" || value.type === "trim_end") return { type: value.type, count: value.count }
  throw error("render", "Unknown render mutation")
}

/** All row diff/optimistic state lives in the UI, never in the Host. */
export function createDesktopUiState() {
  const navigation = createConversationNavigationState()
  const activity = createConversationActivityState()
  const pending = new Map<string, Map<string, ChatRenderItem>>()
  let current: { owner: string; viewId: string; buffer: MutableChatRenderBuffer } | null = null
  const apply = (buffer: MutableChatRenderBuffer, change: ChatRenderBufferChange, owner: string) => {
    switch (change.type) {
      case "append": buffer.append(uiRows(change.items), "response" in change ? change.response : undefined); break
      case "prepend": buffer.prepend(uiRows(change.items), "response" in change ? change.response : undefined); break
      case "update": if (!uiRow(change.item)) throw error("render", "Invalid UI row update"); buffer.update(change.id, change.item); break
      case "trim_start": buffer.trimStart(change.count); break
      case "trim_end": buffer.trimEnd(change.count); break
      case "clear": buffer.clear(); break
      case "error_banner": buffer.push(change.item); break
      case "batch": buffer.batch([...change.mutations.map(mutation),
        // A latest-page response can race the optimistic Send. Reconcile in
        // one UI transaction, keeping the same keyed user row mounted.
        ...(change.mutations.some(m => m.type === "clear")
          ? [{ type: "append" as const, items: [...(pending.get(owner)?.values() ?? [])] }] : []),
      ], change.direction, change.response); break
    }
    if (buffer.snapshot().length > 240) buffer.trimStart(buffer.snapshot().length - 240)
  }
  return {
    navigation, activity,
    current: () => current,
    open(owner: string, viewId: string) {
      current = { owner, viewId, buffer: createChatRenderBuffer() }
      return current
    },
    optimistic(owner: string, input: { id: string; text: string }) {
      if (current?.owner !== owner) return
      const rows = pending.get(owner) ?? new Map<string, ChatRenderItem>()
      const row: ChatRenderItem = { type: "user", id: input.id, inputId: input.id, content: input.text }
      rows.set(input.id, row); pending.set(owner, rows)
      current.buffer.push(row)
    },
    receive(event: HostEvent) {
      if (event.type === "activity") {
        activity.observe(event.activity)
        if (event.activity.status === "completed") pending.get(event.activity.conversationId)?.delete(event.activity.sendId)
      }
      if (event.type === "render" && current?.owner === event.conversationId && current.viewId === event.viewId)
        apply(current.buffer, event.change, event.conversationId)
    },
  }
}
