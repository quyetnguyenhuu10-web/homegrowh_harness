import { createChatContextUsageBuffer, createChatRenderBuffer } from "../presentation/chat_container/buffers.js"
import { createConversationActivityState } from "../presentation/navigation/activity.public.js"
import { createConversationNavigationState } from "../presentation/navigation/state.public.js"
import type { ChatRenderBufferMutation, ChatRenderItem, MutableChatRenderBuffer, ImageAttachment } from "../presentation/chat_container/types.js"
import { object, error, type HostEvent, type ChatRenderBufferChange, type ContextUsage,
  type DesktopResync, type PersistenceIssue } from "../../../desktop_protocol/src/protocol.public.js"
import type { ResyncChanges } from "./resync_controller.js"
import { MAX_RENDER_ROWS } from "../paging_limits.js"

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
  const contextUsage = createChatContextUsageBuffer({ used: null, limit: 0 })
  const usageByConversation = new Map<string, ContextUsage>()
  const persistenceByConversation = new Map<string, PersistenceIssue>()
  let defaultContextLimit = 0
  const pending = new Map<string, Map<string, ChatRenderItem>>()
  // Only the selected view has rendered rows. Native Session and history RAM
  // both arrive through the same backend projection into this one buffer.
  const renderBuffer = createChatRenderBuffer()
  let current: { owner: string; viewId: string; buffer: MutableChatRenderBuffer } | null = null
  const apply = (buffer: MutableChatRenderBuffer, change: ChatRenderBufferChange, owner: string) => {
    // An authoritative echo confirms the optimistic row even if the HTTP
    // acknowledgement is lost. A later request failure must not retract it.
    const echoed = change.type === "append" || change.type === "prepend" ? change.items
      : change.type === "update" ? [change.item]
      : change.type === "batch" ? change.mutations.flatMap(item =>
        item.type === "append" || item.type === "prepend" ? item.items
          : item.type === "update" ? [item.item] : []) : []
    for (const row of echoed) if (uiRow(row) && row.type === "user") {
      const id = row.inputId ?? row.id ?? ""
      const queued = pending.get(owner)?.get(id)
      if (queued?.type === "user") pending.get(owner)?.delete(id)
    }
    switch (change.type) {
      case "append": buffer.append(uiRows(change.items), "response" in change ? change.response : undefined); break
      case "prepend": buffer.prepend(uiRows(change.items), "response" in change ? change.response : undefined); break
      case "update": if (!uiRow(change.item)) throw error("render", "Invalid UI row update"); buffer.update(change.id, change.item); break
      case "trim_start": buffer.trimStart(change.count); break
      case "trim_end": buffer.trimEnd(change.count); break
      case "clear": buffer.batch([{ type: "clear" },
        { type: "append", items: [...(pending.get(owner)?.values() ?? [])] }]); break
      case "error_banner": buffer.push(change.item); break
      case "batch": buffer.batch([...change.mutations.map(mutation),
        // A latest-page response can race the optimistic Send. Keep only
        // unconfirmed local Sends after the authoritative window replacement.
        ...(change.mutations.some(m => m.type === "clear")
          ? [{ type: "append" as const, items: [...(pending.get(owner)?.values() ?? [])] }] : []),
      ], change.direction, change.response); break
    }
    // The backend retains the full Session/history RAM. This single viewport
    // keeps only the bounded current window regardless of its row source.
    const overflow = buffer.snapshot().length - MAX_RENDER_ROWS
    if (overflow > 0) {
      // Paging older must preserve the newly prepended rows and the scroll
      // anchor. Live/newer changes instead discard the oldest mounted rows.
      if (change.type === "batch" && change.direction === "older" || change.type === "prepend")
        buffer.trimEnd(overflow)
      else buffer.trimStart(overflow)
    }
  }
  return {
    navigation, activity, contextUsage,
    persistenceIssue: (owner: string): PersistenceIssue | null => persistenceByConversation.get(owner) ?? null,
    setDefaultContextLimit(limit: number) {
      if (!Number.isSafeInteger(limit) || limit < 0) throw error("context_usage", "Invalid model context limit")
      defaultContextLimit = limit
      if (current === null) contextUsage.set({ used: null, limit })
    },
    current: () => current,
    forget(owner: string) {
      pending.delete(owner); usageByConversation.delete(owner); persistenceByConversation.delete(owner)
      activity.forget(owner)
      if (current?.owner === owner) {
        current = null
        renderBuffer.clear()
        navigation.open(null, null)
        contextUsage.set({ used: null, limit: defaultContextLimit })
      }
    },
    open(owner: string, viewId: string) {
      current = { owner, viewId, buffer: renderBuffer }
      renderBuffer.batch([{ type: "clear" },
        { type: "append", items: [...(pending.get(owner)?.values() ?? [])] }])
      contextUsage.set(usageByConversation.get(owner) ?? { used: null, limit: defaultContextLimit })
      return current
    },
    optimistic(owner: string, input: { id: string; text: string; images?: ImageAttachment[] }) {
      if (current?.owner !== owner) return () => {}
      const buffer = current.buffer
      const rows = pending.get(owner) ?? new Map<string, ChatRenderItem>()
      const row: ChatRenderItem = { type: "user", id: input.id, inputId: input.id,
        content: input.text, activeSessionId: input.id,
        ...(input.images?.length ? { images: input.images.map(image => ({ ...image })) } : {}) }
      rows.set(input.id, row); pending.set(owner, rows)
      buffer.push(row)
      // Retraction is owner-scoped and cannot remove a Host-confirmed row.
      return () => {
        if (pending.get(owner)?.get(input.id) !== row) return
        pending.get(owner)?.delete(input.id)
        if (current?.owner !== owner) return
        const before = buffer.snapshot()
        if (!before.includes(row)) return
        buffer.batch([{ type: "clear" }, { type: "append", items: before.filter(item => item !== row) }])
      }
    },
    resync(snapshot: DesktopResync, changes?: ResyncChanges): boolean {
      const target = current
      if (!target || target.owner !== snapshot.conversationId || target.viewId !== snapshot.viewId) return false
      for (const event of snapshot.activities) {
        if (event.conversationId !== snapshot.conversationId) throw error("resync", "Activity has another owner")
        if (changes?.activities.has(event.sendId)) continue
        activity.observe(event)
        if (event.status !== "running") pending.get(event.conversationId)?.delete(event.sendId)
      }
      if (snapshot.usage && !changes?.usage) {
        usageByConversation.set(snapshot.conversationId, snapshot.usage)
        contextUsage.set(snapshot.usage)
      }
      if (snapshot.persistenceIssue !== undefined && !changes?.persistence) {
        if (snapshot.persistenceIssue) persistenceByConversation.set(snapshot.conversationId, snapshot.persistenceIssue)
        else persistenceByConversation.delete(snapshot.conversationId)
      }
      // The user paged away from the live tail. Restore lifecycle/status only;
      // never discard the older page or shift their reading position.
      if (!snapshot.atTail || changes?.structural) return true
      const remote = uiRows(snapshot.rows)
      const queued = pending.get(snapshot.conversationId)
      for (const [id] of queued ?? []) {
        if (remote.some(row => row.type === "user" && (row.inputId === id || row.id === id))) queued?.delete(id)
      }
      const previous = target.buffer.snapshot()
      const existing = new Map(previous.flatMap(row => row.id ? [[row.id, row] as const] : []))
      const protectedRows = changes?.rows ?? new Set<string>()
      const remoteIds = new Set(remote.map(row => row.id))
      const previousPositions = new Map(previous.flatMap((row, index) =>
        row.id ? [[row.id, index] as const] : []))
      // Keep a historical prefix only when the current window overlaps the
      // latest snapshot. Rows received during the HTTP read keep their own
      // position relative to the common IDs, so a delayed tool cannot be
      // pushed below a newer assistant reply by the catch-up operation.
      const overlap = previous.some(row => remoteIds.has(row.id))
      const ordered: ChatRenderItem[] = []
      let cursor = 0
      for (const row of remote) {
        const position = row.id ? previousPositions.get(row.id) : undefined
        if (overlap && position !== undefined && position >= cursor) {
          ordered.push(...previous.slice(cursor, position).filter(item =>
            !remoteIds.has(item.id) && (cursor === 0 || !!item.id && protectedRows.has(item.id))))
          cursor = position + 1
        }
        ordered.push(row.id && protectedRows.has(row.id) ? existing.get(row.id) ?? row : row)
      }
      ordered.push(...previous.slice(overlap ? cursor : 0).filter(row =>
        !!row.id && protectedRows.has(row.id) && !remoteIds.has(row.id)))
      ordered.push(...(queued?.values() ?? []))
      const seen = new Set<string>()
      const unique = ordered.filter(row => !row.id || !seen.has(row.id) && !!seen.add(row.id))
      const next = unique.slice(-MAX_RENDER_ROWS)
      if (previous.length === next.length && previous.every((row, index) => row.id === next[index]?.id)) {
        // A normal resume only updates changed rows, retaining keyed DOM and
        // the current scroll anchor instead of clearing the whole transcript.
        target.buffer.append(next)
      } else {
        target.buffer.batch([{ type: "clear" }, { type: "append", items: next }])
      }
      return true
    },
    receive(event: HostEvent) {
      if (event.type === "persistence") {
        if (event.issue) persistenceByConversation.set(event.conversationId, event.issue)
        else persistenceByConversation.delete(event.conversationId)
      }
      if (event.type === "context_usage") {
        if (!Number.isSafeInteger(event.usage.used) || event.usage.used < 0
          || !Number.isSafeInteger(event.usage.limit) || event.usage.limit <= 0)
          throw error("context_usage", "Invalid Session usage event")
        usageByConversation.set(event.conversationId, event.usage)
        if (current?.owner === event.conversationId) contextUsage.set(event.usage)
      }
      if (event.type === "activity") {
        activity.observe(event.activity)
        if (event.activity.status === "completed") pending.get(event.activity.conversationId)?.delete(event.activity.sendId)
      }
      if (event.type === "render" && current?.owner === event.conversationId && current.viewId === event.viewId)
        apply(current.buffer, event.change, event.conversationId)
    },
  }
}
