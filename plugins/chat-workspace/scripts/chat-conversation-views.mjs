import { createTimelineWindow } from "@hh/conversation-timeline"
import { PAGE_SIZE, MAX_RENDER_ROWS } from "../../../package/chat-workspace/src/paging_limits.shared_leaf.ts"

const fault = (operation, message) => ({
  source: "chat_workspace", operation, type: "state_error", message, data: [], causes: [],
})

export function createChatConversationViews({ client, service, notify }) {
  const views = new Map()
  const live = new Map()
  const activities = new Map()
  const durationReads = new Map()
  // A Session's native EOF is not a durable SQLite commit. Only Root's
  // confirmed seal (from its SQLite read API or the live terminal receipt)
  // can make a duration row final and unlock copy/feedback controls.
  const sealed = new Map()
  const sealKey = (conversationId, sendId) => JSON.stringify([conversationId, sendId])
  const rememberSeal = (conversationId, sendId, rating) => {
    const key = sealKey(conversationId, sendId)
    sealed.set(key, { ...(sealed.get(key) ?? {}),
      ...(rating === undefined ? {} : { rating }) })
    if (sealed.size > 8192) sealed.delete(sealed.keys().next().value)
  }
  const applySeal = (conversationId, row) => {
    if (row?.type !== "session_duration" || typeof row.sendId !== "string") return row
    const state = sealed.get(sealKey(conversationId, row.sendId))
    return state ? { ...row, finalized: true,
      ...(state.rating === undefined ? {} : { rating: state.rating }) } : row
  }
  let primaryId
  const ownView = request => {
    const view = views.get(request.viewId)
    return view?.conversationId === request.conversationId ? view : null
  }
  const rowsFor = (view, durable = view.durable) => {
    const rows = new Map(durable.map(row => [row.id, applySeal(view.conversationId, row)]))
    for (const [id, row] of live.get(view.conversationId) ?? [])
      rows.set(id, applySeal(view.conversationId, row))
    return [...rows.values()]
  }
  const load = async (conversationId, { includeFileChanges = true } = {}) => {
    const snapshot = await client.readHistory({ conversationId })
    if (!snapshot || !Array.isArray(snapshot.events)) throw fault("history", "Invalid Root conversation history")
    const result = await service.handle("presentation.displayDelta", {
      conversationId, initial: true, terminals: [],
      events: snapshot.events.map((event, index) => ({ ...event,
        row_position: event.row_position ?? index + 1 })),
    })
    if (!Array.isArray(result?.rows)) throw fault("history", "Invalid Chat history projection")
    // A terminal seal must not be held hostage by the independent file-change
    // journal/Undo owner. The live seal recovery needs only the Root-authored
    // Session duration and can read the file rows during normal history open.
    const localRows = includeFileChanges ? await service.fileChangeRows(conversationId) : []
    const rows = result.rows.map(({ row }) => row)
    for (const row of localRows) {
      const existing = rows.findIndex(candidate => candidate.id === row.id)
      if (existing !== -1) rows[existing] = row
      else {
        const last = rows.findLastIndex(candidate => candidate.sendId === row.sendId || candidate.inputId === row.sendId)
        rows.splice(last === -1 ? rows.length : last + 1, 0, row)
      }
    }
    // The native/Chat history projection cannot infer SQLite durability from
    // session_finished. The previous in-process Host hydrated each duration
    // via read_send_states; preserve that contract across the Root/Chat split.
    const sendIds = [...new Set(rows.filter(row => row?.type === "session_duration"
      && typeof row.sendId === "string").map(row => row.sendId))]
    for (let index = 0; index < sendIds.length; index += 256) {
      const batch = sendIds.slice(index, index + 256)
      const states = await client.readSendStates({ conversationId, sendIds: batch })
      if (!states || typeof states !== "object" || Array.isArray(states))
        throw fault("history", "Root returned invalid durable Send seal states")
      for (const sendId of batch) {
        const state = states[sendId]
        if (!state || typeof state !== "object" || typeof state.sealed !== "boolean"
          || state.feedback !== null && state.feedback !== "like" && state.feedback !== "dislike"
          || state.sealed && (typeof state.through_position !== "string"
            || !/^[1-9][0-9]*$/.test(state.through_position)))
          throw fault("history", "Root returned invalid durable Send seal state")
        if (state.sealed) rememberSeal(conversationId, sendId, state.feedback)
      }
    }
    return rows.map(row => applySeal(conversationId, row))
  }
  const release = view => {
    if (!view) return false
    views.delete(view.id)
    if (primaryId === view.id) primaryId = undefined
    return true
  }
  const open = request => {
    const prior = views.get(request.viewId)
    if (prior && prior.conversationId !== request.conversationId)
      throw fault("open", "View belongs to another conversation")
    if (prior) return prior.opening
    if (!request.secondary && primaryId) release(views.get(primaryId))
    const view = { id: request.viewId, conversationId: request.conversationId,
      durable: [], window: createTimelineWindow({ pageSize: PAGE_SIZE, maxRows: MAX_RENDER_ROWS, hasOlder: false }),
      loading: true }
    views.set(view.id, view)
    if (!request.secondary) primaryId = view.id
    view.opening = (async () => {
      try {
        const selection = await service.handle("model.open", { owner: { id: view.conversationId } })
        view.durable = await load(view.conversationId)
        if (views.get(view.id) === view) {
          if (!request.secondary) await service.handle("conversation.select", { conversationId: view.conversationId })
          if (views.get(view.id) === view) notify({ type: "render", conversationId: view.conversationId,
            viewId: view.id, change: view.window.open(rowsFor(view)) })
        }
        return selection
      } catch (cause) {
        if (views.get(view.id) === view) release(view)
        throw cause
      } finally { view.loading = false }
    })()
    return view.opening
  }
  const refreshSealedDuration = (conversationId, sendId) => {
    // Live Tool Executor projection emits tool/text rows, but Root owns the
    // canonical user, first-AI and Session EOF timestamps. Reconstruct the
    // exact duration row from Root's *already sealed* SQLite history instead
    // of deriving a fictional completion time from the browser clock.
    if (![...views.values()].some(view => view.conversationId === conversationId)) return
    const key = sealKey(conversationId, sendId)
    if (durationReads.has(key)) return
    const task = (async () => {
      const rows = await load(conversationId, { includeFileChanges: false })
      const duration = rows.find(row => row.type === "session_duration" && row.sendId === sendId)
      if (!duration) return
      onEvent("presentation.render", { conversationId, sendId, row: duration, initial: true })
    })().catch(cause => {
      notify({ type: "error", error: {
        source: "chat_workspace", operation: "duration_restore", type: "dependency_error",
        message: "Could not restore the sealed Session duration from Root history",
        data: [{ conversationId, sendId }],
        causes: [cause && typeof cause === "object" && typeof cause.message === "string"
          ? { source: "chat_workspace", operation: "duration_restore", type: "dependency_error",
            message: cause.message, data: [], causes: [] } : []].flat(),
      } })
    }).finally(() => durationReads.delete(key))
    durationReads.set(key, task)
  }
  const onEvent = (name, payload) => {
    if (name === "presentation.render") {
      const { conversationId, row, initial } = payload
      if (!row?.id) return
      const current = applySeal(conversationId, row)
      let remembered = live.get(conversationId)
      if (!remembered) { remembered = new Map(); live.set(conversationId, remembered) }
      remembered.set(row.id, current)
      for (const view of views.values()) {
        if (view.conversationId !== conversationId || view.loading) continue
        let change
        if (view.window.ids().includes(row.id)) change = { type: "update", id: row.id, item: current }
        else if (initial && view.window.atTail()) {
          const size = view.window.ids().length
          view.window.live(current)
          change = size >= MAX_RENDER_ROWS
            ? { type: "batch", mutations: [{ type: "append", items: [current] }, { type: "trim_start", count: 1 }] }
            : { type: "append", items: [current] }
        }
        if (change) notify({ type: "render", conversationId, viewId: view.id, change })
      }
      return
    }
    if (name === "send_persisted"
      && typeof payload?.conversationId === "string" && typeof payload?.sendId === "string"
      && typeof payload?.throughPosition === "string"
      && /^[1-9][0-9]*$/.test(payload.throughPosition)) {
      rememberSeal(payload.conversationId, payload.sendId, payload.rating)
      const remembered = live.get(payload.conversationId)
      let durationExists = false
      if (remembered) for (const [id, row] of remembered)
        if (row.type === "session_duration" && row.sendId === payload.sendId) {
          durationExists = true
          remembered.set(id, applySeal(payload.conversationId, row))
        }
      // The original Host updated the *same duration row* at SQLite seal.
      // Publish a keyed update without reloading/reordering the history, and
      // only use the slower legacy-history recovery when the native EOF row
      // was genuinely missed (such as an old Root running during migration).
      for (const view of views.values()) {
        if (view.conversationId !== payload.conversationId) continue
        const row = [...(remembered?.values() ?? []), ...view.durable]
          .find(item => item.type === "session_duration" && item.sendId === payload.sendId)
        if (!row) continue
        durationExists = true
        if (view.loading || !view.window.ids().includes(row.id)) continue
        notify({ type: "render", conversationId: payload.conversationId, viewId: view.id,
          change: { type: "update", id: row.id, item: applySeal(payload.conversationId, row) } })
      }
      if (!durationExists) refreshSealedDuration(payload.conversationId, payload.sendId)
    }
    if (name === "activity") {
      const key = JSON.stringify([payload.conversationId, payload.sendId])
      if (activities.get(key)?.status !== "running" && activities.has(key) && payload.status === "running") return
      activities.set(key, payload)
      notify({ type: "activity", activity: payload })
      return
    }
    if (name === "workspace_catalog") notify({ type: "catalog", conversations: payload.conversations })
    else if (name === "workspace_error") notify({ type: "error", error: payload })
    else if (name === payload?.type) notify(payload)
    else if (["model_catalog", "mcp_catalog", "file_undo_result", "file_undo_finished", "send_persisted",
      "ui_preferences_changed", "context_usage", "workspace_access_requested", "workspace_access_resolved",
      "terminal_unsandboxed_requested", "terminal_unsandboxed_resolved", "draft_queue",
      "draft_confirmed"].includes(name)) notify({ type: name, ...payload })
  }
  const request = async input => {
    if (input.method === "bootstrap") return service.desktopBootstrap(input.knownModelCatalogToken, [...activities.values()])
    if (input.method === "activity_snapshot") return [...activities.values()]
    if (input.method === "open") return open(input)
    if (input.method === "release_view") return release(ownView(input))
    if (input.method === "page") {
      const view = ownView(input)
      return !view || view.loading ? false : view.window.page(rowsFor(view), input.page)
    }
    if (input.method === "resync") {
      const view = ownView(input)
      if (!view || view.loading) return null
      const conversations = await service.handle("navigation.snapshot", {})
      if (views.get(view.id) !== view) return null
      return { conversationId: view.conversationId, viewId: view.id, ...view.window.sync(rowsFor(view)),
        conversations, status: "", activities: [...activities.values()]
          .filter(item => item.conversationId === view.conversationId).slice(-64) }
    }
    if (input.method === "delete_conversation") {
      const result = await service.handleDesktopRequest(input)
      for (const view of views.values()) if (view.conversationId === result.deletedId) release(view)
      live.delete(result.deletedId)
      for (const key of sealed.keys())
        if (key.startsWith(JSON.stringify([result.deletedId]).slice(0, -1) + ","))
          sealed.delete(key)
      return result
    }
    return service.handleDesktopRequest(input)
  }
  return { onEvent, request }
}
