import type { ClientStateOptions, ClientRenderBuffer, ClientRow as ChatRenderItem,
  ClientMutation as ChatRenderBufferMutation, ClientChange as ChatRenderBufferChange,
  ClientEvent, ClientSnapshot, ContextUsage, PersistenceIssue,
  ImageAttachment, NavigationPort, ActivityPort, UsagePort, ResyncChanges } from "./types.js"
import { clientError } from "./error.js"

/** Client-side viewport projection only. The backend retains authoritative history. */
export function createChatClientState<B extends ClientRenderBuffer, N extends NavigationPort,
  A extends ActivityPort, U extends UsagePort>(options: ClientStateOptions<B, N, A, U>) {
  const { navigation, activity, contextUsage, createRenderBuffer, isRow: uiRow } = options
  const error = options.error ?? clientError
  const now = options.now ?? Date.now
  const MAX_RENDER_ROWS = options.maxRenderRows
  if (!Number.isSafeInteger(MAX_RENDER_ROWS) || MAX_RENDER_ROWS <= 0)
    throw error("viewport", "maxRenderRows must be a positive safe integer")
  function uiRows(values: readonly unknown[]): readonly ChatRenderItem[] {
    if (!values.every(uiRow)) throw error("render", "Invalid UI render row")
    return values
  }
  /** Unconfirmed Sends have no SQLite ordinal. Insert them before the first
   * later authoritative USER turn, never after replies to that later turn.
   * Keep the authoritative timeline untouched; timestamps are only an anchor
   * for local, unsaved user rows, not a sort key for native events. */
  function withUnconfirmedSends(history: readonly ChatRenderItem[], pending: Iterable<ChatRenderItem>): ChatRenderItem[] {
    const result = [...history]
    const ids = new Set(history.flatMap(row => row.id ? [row.id] : []))
    for (const row of pending) {
      if (row.id && ids.has(row.id)) continue
      const index = row.type === "user" && row.timestampMs !== undefined
        ? result.findIndex(item => item.type === "user" && item.timestampMs !== undefined
          && item.timestampMs > row.timestampMs!) : -1
      if (index < 0) result.push(row)
      else result.splice(index, 0, row)
      if (row.id) ids.add(row.id)
    }
    return result
  }
  /** Native user echoes may arrive after their own tool/reply fragments. The
   * user has already sent that turn: put its immutable native ID before the
   * first row explicitly owned by that Send, keeping all other native rows in
   * their original relative order. Never order unrelated rows by timestamps. */
  function placeLateSendUsers(history: readonly ChatRenderItem[],
    mounted: readonly ChatRenderItem[] = []): readonly ChatRenderItem[] {
    const rows = [...history]
    let moved = false
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index]!
      if (row.type !== "user") continue
      const sendId = row.inputId ?? row.id
      if (!sendId) continue
      const first = rows.findIndex((item, at) => at < index && item.type !== "user"
        && (item.sendId === sendId || item.activeSessionId === sendId))
      if (first < 0) continue
      rows.splice(index, 1)
      rows.splice(first, 0, row)
      moved = true
    }
    // Older native replies and legacy fragments can lack sendId entirely.
    // The mounted optimistic user still proves their original relative order.
    // Preserve it across native full-page receipts and HTTP resync, using only
    // stable row IDs already present on both sides of the handoff.
    for (let index = 0; index < mounted.length; index++) {
      const prior = mounted[index]!
      if (prior.type !== "user" || !prior.id) continue
      const userAt = rows.findIndex(row => row.id === prior.id)
      if (userAt < 0) continue
      const successor = mounted.slice(index + 1).find(candidate => candidate.id
        && rows.some(row => row.id === candidate.id))
      if (!successor?.id) continue
      const successorAt = rows.findIndex(row => row.id === successor.id)
      if (successorAt < 0 || successorAt >= userAt) continue
      const [user] = rows.splice(userAt, 1)
      rows.splice(successorAt, 0, user!)
      moved = true
    }
    return moved ? rows : history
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


  const usageByConversation = new Map<string, ContextUsage>()
  const persistenceByConversation = new Map<string, PersistenceIssue>()
  let defaultContextLimit = 0
  const pending = new Map<string, Map<string, ChatRenderItem>>()
  const failedSends = new Map<string, Set<string>>()
  const settledSends = new Map<string, Set<string>>()
  const settledRow = (owner: string, row: ChatRenderItem): ChatRenderItem => {
    if (!row.activeSessionId || !settledSends.get(owner)?.has(row.activeSessionId)) return row
    const { activeSessionId: _active, ...ordinary } = row
    return ordinary
  }
  const settle = (owner: string, sendId: string) => {
    const receipts = settledSends.get(owner) ?? new Set<string>()
    if (receipts.has(sendId)) return
    receipts.add(sendId)
    settledSends.set(owner, receipts)
    if (current?.owner !== owner) return
    const updates = current.buffer.snapshot().flatMap(row => row.id && row.activeSessionId === sendId
      ? [{ type: "update" as const, id: row.id, item: settledRow(owner, row) }] : [])
    if (updates.length) current.buffer.batch(updates)
  }
  /** One failed, unconfirmed Send retracts its complete presentation, not just
   * the user bubble. Native rows have sendId; provisional users have inputId.
   * Never suppress another Send or an unowned renderer diagnostic. */
  const visibleSendRow = (owner: string, row: { type: string; inputId?: string; id?: string; sendId?: string }) =>
    row.type === "error" || !failedSends.get(owner)?.has(row.type === "user"
      ? row.inputId ?? row.sendId ?? row.id ?? "" : row.sendId ?? "")
  // Renderer-only Cancel intent: the native command ID does not exist yet.
  // Never store this temporary row in Session RAM/SQLite or pretend that its
  // identity is a native command. The first native Cancel row replaces it.
  const pendingCancels = new Map<string, ChatRenderItem>()
  // Only the selected view has rendered rows. Native Session and history RAM
  // both arrive through the same backend projection into this one buffer.
  const renderBuffer = createRenderBuffer()
  // Backend history is authoritative, but the *mounted* viewport is owned by
  // the UI. Even when the backend republishes a whole window, never tear down
  // unchanged local rows. Legacy non-React buffer implementations retain the
  // old batch contract without imposing it on the production render buffer.
  const reconcileRows = (buffer: B, next: readonly ChatRenderItem[],
    direction?: "older" | "newer", response?: Parameters<B["append"]>[1]) => {
    if (buffer.reconcileSnapshot) buffer.reconcileSnapshot(next, direction, response)
    else buffer.batch([{ type: "clear" }, { type: "append", items: next }], direction, response)
  }
  let current: { owner: string; viewId: string; buffer: B } | null = null
  const dropCancelIntent = (owner: string) => {
    const provisional = pendingCancels.get(owner)
    if (!provisional) return
    pendingCancels.delete(owner)
    if (current?.owner !== owner) return
    const rows = renderBuffer.snapshot()
    const index = rows.findIndex(row => row.id === provisional.id)
    if (index < 0) return
    if (index === rows.length - 1) renderBuffer.trimEnd(1)
    else reconcileRows(renderBuffer, rows.filter(row => row.id !== provisional.id))
  }
  const authoritativeCancel = (change: ChatRenderBufferChange, owner: string): ChatRenderItem | null => {
    const intent = pendingCancels.get(owner)
    if (!intent?.id) return null
    const sendId = intent.id.slice(`ui-cancel-intent:${owner}:`.length)
    const rows = change.type === "append" || change.type === "prepend" ? change.items
      : change.type === "update" ? [change.item]
        : change.type === "batch" ? change.mutations.flatMap(item =>
          item.type === "append" || item.type === "prepend" ? item.items
            : item.type === "update" ? [item.item] : []) : []
    const matched = rows.find(row => row.type === "tool" && row.name === "cancel"
      && typeof row.id === "string" && row.id.startsWith(`cancel:${owner}:${sendId}:`))
    return matched && uiRow(matched) ? matched : null
  }
  const apply = (buffer: B, change: ChatRenderBufferChange, owner: string) => {
    // A failed pre-model Send retracts all of its transcript rows. Late Host
    // echoes and resync snapshots cannot bring either side of it back.
    if (change.type === "append" || change.type === "prepend")
      change = { ...change, items: change.items.filter(row => visibleSendRow(owner, row)).map(row => settledRow(owner, row)) }
    else if (change.type === "update") {
      if (!visibleSendRow(owner, change.item)) return
      change = { ...change, item: settledRow(owner, change.item) }
    }
    else if (change.type === "batch")
      change = { ...change, mutations: change.mutations.flatMap<ChatRenderBufferMutation>(item => {
        if (item.type === "append" || item.type === "prepend")
          return [{ ...item, items: item.items.filter(row => visibleSendRow(owner, row)).map(row => settledRow(owner, row)) }]
        if (item.type === "update") return visibleSendRow(owner, item.item)
          ? [{ ...item, item: settledRow(owner, item.item) }] : []
        return [item]
      }) }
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
      if (queued?.type === "user") {
        pending.get(owner)?.delete(id)
        const before = buffer.snapshot()
        const position = before.indexOf(queued)
        if (position >= 0 && !(change.type === "batch"
          && change.mutations.some(item => item.type === "clear"))) {
          // Replace the optimistic row at its existing position, rather than
          // appending an authoritative duplicate below the native reply.
          reconcileRows(buffer, before.map(item => item === queued ? row : item))
        }
      }
    }
    switch (change.type) {
      case "append": buffer.append(uiRows(change.items), "response" in change ? change.response : undefined); break
      case "prepend": buffer.prepend(uiRows(change.items), "response" in change ? change.response : undefined); break
      case "update": if (!uiRow(change.item)) throw error("render", "Invalid UI row update"); buffer.update(change.id, change.item); break
      case "trim_start": buffer.trimStart(change.count); break
      case "trim_end": buffer.trimEnd(change.count); break
      case "clear": reconcileRows(buffer, [...(pending.get(owner)?.values() ?? []),
        ...(pendingCancels.get(owner) ? [pendingCancels.get(owner)!] : [])].map(row => settledRow(owner, row))); break
      case "error_banner": buffer.push(change.item); break
      case "batch": {
        if (!change.mutations.some(item => item.type === "clear")) {
          buffer.batch(change.mutations.map(mutation), change.direction, change.response)
          break
        }
        // A replaced page can contain a newer native Send while an older
        // failed/preflight Send is still locally unconfirmed. Merge by the
        // real user-turn timestamps, not by blindly appending the local row.
        // The common native history receipt is a clear followed by one full
        // append. It is a *snapshot*, not a request to replay N buffer appends
        // or notify React of a clear. Read it directly in O(n); keep the
        // general mutation interpreter for mixed/duplicate-ID receipts.
        const [first, second] = change.mutations
        const snapshot = change.mutations.length === 2 && first?.type === "clear"
          && second?.type === "append" ? second.items : null
        const ids = new Set<string>()
        const unique = snapshot && snapshot.every(row => !row.id || !ids.has(row.id) && !!ids.add(row.id))
        let authoritativeRows: readonly ChatRenderItem[]
        if (unique && snapshot) authoritativeRows = uiRows(snapshot)
        else {
          const authoritative = createRenderBuffer()
          authoritative.batch(change.mutations.map(mutation))
          authoritativeRows = authoritative.snapshot()
        }
        const next = withUnconfirmedSends(placeLateSendUsers(authoritativeRows, buffer.snapshot()),
          pending.get(owner)?.values() ?? [])
        if (pendingCancels.get(owner)) next.push(pendingCancels.get(owner)!)
        // A full page replacement must never transiently mount more than the
        // viewport cap before a separate trim notification.
        const bounded = next.length > MAX_RENDER_ROWS
          ? change.direction === "older" ? next.slice(0, MAX_RENDER_ROWS) : next.slice(-MAX_RENDER_ROWS)
          : next
        reconcileRows(buffer, bounded.map(row => settledRow(owner, row)), change.direction, change.response)
        break
      }
    }
    // Incremental late echoes have the same native ID as their optimistic
    // counterpart. A cold view can also receive tools before that user row.
    // Repair only this out-of-order case; ordinary appends retain their keys.
    if (echoed.some(row => row.type === "user")) {
      const before = buffer.snapshot()
      const aligned = placeLateSendUsers(before)
      if (aligned !== before) reconcileRows(buffer, aligned)
    }
    // The backend owns the bounded history window and active Session state.
    // This viewport independently enforces the mounted-row limit.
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
    optimisticCancel(owner: string, sendId: string) {
      if (current?.owner !== owner || pendingCancels.has(owner)) return () => {}
      const row: ChatRenderItem = { id: `ui-cancel-intent:${owner}:${sendId}`,
        type: "tool", name: "cancel", payload: { status: "running" },
        lifecycle: { status: "running", startedAtMs: now() } }
      pendingCancels.set(owner, row)
      current.buffer.push(row)
      return () => { if (pendingCancels.get(owner) === row) dropCancelIntent(owner) }
    },
    persistenceIssue: (owner: string): PersistenceIssue | null => persistenceByConversation.get(owner) ?? null,
    setDefaultContextLimit(limit: number) {
      if (!Number.isSafeInteger(limit) || limit < 0) throw error("context_usage", "Invalid model context limit")
      defaultContextLimit = limit
      if (current === null) contextUsage.set({ used: null, limit })
    },
    current: () => current,
    draftBuffer() {
      if (current) throw error("draft", "Close the previous view before creating a draft")
      return renderBuffer
    },
    promoteDraft(owner: string, viewId: string, input: { id: string; text: string; images?: ImageAttachment[] }) {
      if (current || !owner || !viewId) throw error("promote", "Invalid draft promotion")
      const before = renderBuffer.snapshot()
      const original = before.find(row => row.type === "user" && row.inputId === input.id)
      if (!original || original.type !== "user") throw error("promote", "Missing first Send row")
      current = { owner, viewId, buffer: renderBuffer }
      const row: ChatRenderItem = settledRow(owner, { ...original, content: input.text,
        activeSessionId: input.id, images: input.images })
      if (visibleSendRow(owner, row)) {
        const rows = pending.get(owner) ?? new Map<string, ChatRenderItem>()
        rows.set(input.id, row); pending.set(owner, rows)
        reconcileRows(renderBuffer, before.map(item => item === original ? row : item))
      } else reconcileRows(renderBuffer, before.filter(item => item !== original))
      contextUsage.set(usageByConversation.get(owner) ?? { used: null, limit: defaultContextLimit })
      return current
    },
    closeView() {
      current = null
      renderBuffer.clear()
      contextUsage.set({ used: null, limit: defaultContextLimit })
    },
    forget(owner: string) {
      pendingCancels.delete(owner)
      pending.delete(owner); failedSends.delete(owner); settledSends.delete(owner)
      usageByConversation.delete(owner); persistenceByConversation.delete(owner)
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
        { type: "append", items: [...(pending.get(owner)?.values() ?? []),
          ...(pendingCancels.get(owner) ? [pendingCancels.get(owner)!] : [])].map(row => settledRow(owner, row)) }])
      contextUsage.set(usageByConversation.get(owner) ?? { used: null, limit: defaultContextLimit })
      return current
    },
    optimistic(owner: string, input: { id: string; text: string; images?: ImageAttachment[] }) {
      if (current?.owner !== owner) return () => {}
      const buffer = current.buffer
      const rows = pending.get(owner) ?? new Map<string, ChatRenderItem>()
      const row: ChatRenderItem = { type: "user", id: input.id, inputId: input.id,
        content: input.text, timestampMs: now(), activeSessionId: input.id,
        ...(input.images?.length ? { images: input.images.map(image => ({ ...image })) } : {}) }
      rows.set(input.id, row); pending.set(owner, rows)
      buffer.push(row)
      // Retraction is owner-scoped and cannot remove a Host-confirmed row.
      return () => {
        if (pending.get(owner)?.get(input.id) !== row) return
        pending.get(owner)?.delete(input.id)
        if (current?.owner !== owner) return
        const before = buffer.snapshot()
        // A terminal receipt may already have removed only its active marker.
        // The pending-map identity above, not the projected object identity,
        // proves that no authoritative user echo has claimed this row.
        if (!before.some(item => item.id === row.id)) return
        reconcileRows(buffer, before.filter(item => item.id !== row.id))
      }
    },
    resync(snapshot: ClientSnapshot, changes?: ResyncChanges): boolean {
      const target = current
      if (!target || target.owner !== snapshot.conversationId || target.viewId !== snapshot.viewId) return false
      const edgeReceipt = !changes?.structural && typeof snapshot.hasOlder === "boolean"
        && typeof snapshot.hasNewer === "boolean"
        ? { requestId: 0, hasMore: snapshot.hasOlder, hasOlder: snapshot.hasOlder, hasNewer: snapshot.hasNewer }
        : undefined
      for (const event of snapshot.activities) {
        if (event.conversationId !== snapshot.conversationId) throw error("resync", "Activity has another owner")
        if (changes?.activities.has(event.sendId)) continue
        if (event.status !== "running") settle(event.conversationId, event.sendId)
        activity.observe(event)
        if (event.status === "failed" && event.retractUserMessage === true) {
          let ids = failedSends.get(event.conversationId)
          if (!ids) { ids = new Set(); failedSends.set(event.conversationId, ids) }
          ids.add(event.sendId)
          pending.get(event.conversationId)?.delete(event.sendId)
        }
        // An activity receipt is not proof that the user message was persisted.
        // An interrupted Send can fail before its user row reaches native/DB.
        // Only the actual authoritative row echo may clear an optimistic Send.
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
      // never replace the older page or shift its position except to retract
      // the explicitly failed Send that may still be present in this viewport.
      if (!snapshot.atTail || changes?.structural) {
        const before = target.buffer.snapshot()
        const visible = before.filter(row => visibleSendRow(snapshot.conversationId, row))
        if (visible.length !== before.length || edgeReceipt) reconcileRows(target.buffer, visible, undefined, edgeReceipt)
        return true
      }
      const remote = uiRows(snapshot.rows).filter(row => visibleSendRow(snapshot.conversationId, row))
        .map(row => settledRow(snapshot.conversationId, row))
      const intent = pendingCancels.get(snapshot.conversationId)
      if (intent?.id) {
        const sendId = intent.id.slice(`ui-cancel-intent:${snapshot.conversationId}:`.length)
        if (remote.some(row => row.type === "tool" && row.name === "cancel"
          && row.id?.startsWith(`cancel:${snapshot.conversationId}:${sendId}:`)))
          dropCancelIntent(snapshot.conversationId)
      }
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
      // Older provisional rows can also survive the previous-window overlap
      // merge. Remove them first so the timestamp insertion is the single
      // authority for their position and they cannot be pinned at either end.
      const provisionalIds = new Set(queued?.keys() ?? [])
      const merged = withUnconfirmedSends(placeLateSendUsers(
        ordered.filter(row => !row.id || !provisionalIds.has(row.id)), previous), queued?.values() ?? [])
      if (pendingCancels.get(snapshot.conversationId)) merged.push(pendingCancels.get(snapshot.conversationId)!)
      const seen = new Set<string>()
      const unique = merged.filter(row => !row.id || !seen.has(row.id) && !!seen.add(row.id))
      const next = unique.slice(-MAX_RENDER_ROWS).map(row => settledRow(snapshot.conversationId, row))
      // Repeated full snapshots and shifted windows both converge through the
      // single UI-owned keyed buffer. Identical snapshots have no notification;
      // only changed rows or a genuine insert/remove reach React.
      reconcileRows(target.buffer, next, undefined, edgeReceipt)
      return true
    },
    receive(event: ClientEvent) {
      // Apply the real backend activity before row/buffer observers. A slow or
      // failing presentation subscriber cannot leave native truth at running.
      if (event.type === "activity") activity.observe(event.activity)
      if (event.type === "render" && current?.owner === event.conversationId
        && current.viewId === event.viewId) {
        const native = authoritativeCancel(event.change, event.conversationId)
        if (native) {
          const provisional = pendingCancels.get(event.conversationId)
          pendingCancels.delete(event.conversationId)
          // Preserve the mounted Cancel row/gradient while switching from the
          // UI-only intent to the real native command identity. One atomic
          // update avoids a remove/append frame and a restarted animation.
          if (provisional?.id && current?.owner === event.conversationId)
            current.buffer.update(provisional.id, native)
        }
      }
      if (event.type === "activity" && event.activity.status !== "running") {
        settle(event.activity.conversationId, event.activity.sendId)
        if (event.activity.status === "failed" && event.activity.retractUserMessage === true) {
          const owner = event.activity.conversationId, sendId = event.activity.sendId
          let ids = failedSends.get(owner)
          if (!ids) { ids = new Set(); failedSends.set(owner, ids) }
          ids.add(sendId)
          pending.get(owner)?.delete(sendId)
          if (current?.owner === owner) {
            const before = current.buffer.snapshot()
            const next = before.filter(row => visibleSendRow(owner, row))
            if (next.length !== before.length)
              reconcileRows(current.buffer, next)
          }
        }
        const provisional = pendingCancels.get(event.activity.conversationId)
        if (provisional?.id === `ui-cancel-intent:${event.activity.conversationId}:${event.activity.sendId}`) {
          pendingCancels.delete(event.activity.conversationId)
          if (current?.owner === event.activity.conversationId && provisional.type === "tool") {
            const status = event.activity.status === "completed" ? "completed" : "failed"
            current.buffer.update(provisional.id, { id: provisional.id, type: "tool", name: "cancel",
              payload: { status },
              lifecycle: { status, startedAtMs: provisional.lifecycle?.startedAtMs ?? now(),
                finishedAtMs: now() } })
          }
        }
      }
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
      if (event.type === "render" && current?.owner === event.conversationId && current.viewId === event.viewId)
        apply(current.buffer, event.change, event.conversationId)
    },
  }
}
