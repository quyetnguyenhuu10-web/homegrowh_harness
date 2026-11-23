import type { ChatRenderItem } from "@hh/desktop-protocol/types"
import type { ChatRenderItem as ProtocolRenderItem, ProtocolError } from "@hh/desktop-protocol/types"
import type { ConversationOwner } from "./host.owner.contract.js"
import type { createDisplayProjectionOwner } from "./display_projection.js";
import type { DisplayTerminalChange } from "./display_projection.contract.js";
import type { IndexedPageCursor } from "./paging.js"
import { sessionDurationRowId } from "./transcript_identity.shared_leaf.js"
import type { createSessionRowRam } from "./session_row_ram.js"
import { invoke } from "./capability.js"

/** History uses the same exact PluginHandle boundary as its invoke operation. */
type PluginHandle = Parameters<typeof invoke>[0]

type DurableHistoryPage = {
  rows: readonly { id: string; ordinal: string; row: unknown }[]
  hasOld: boolean
  hasNew: boolean
  caughtUp: boolean
}

type HistoryDependencies = {
  dbRoot: string
  catalogDbPath?: string
  repoFor(owner: ConversationOwner): string
  loadLatestPage(conversationId: string, repo: string, dbPath: string, catalogDbPath?: string): Promise<DurableHistoryPage>
  loadPage(conversationId: string, repo: string, cursor: IndexedPageCursor,
    direction: "old" | "new", dbPath: string, catalogDbPath?: string): Promise<DurableHistoryPage>
  display: Pick<ReturnType<typeof createDisplayProjectionOwner>,
    "createDisplayProjection" | "isDisplayTool" | "isDisplayEvent">
  validation: {
    error(operation: string, message: string, data?: unknown[]): ProtocolError
    object(value: unknown): value is Record<string, unknown>
    isRenderItem(value: unknown): value is ProtocolRenderItem
  }
  database: PluginHandle
  toolDocument: unknown
  payloadTypes: string[]
  /** The original Tool Status/Display Projection executes in the separate
   * Workspace Backend. Root still owns the exact DB delta and its checkpoint. */
  remoteProjectDelta?: (conversationId: string, events: readonly unknown[],
    terminals: readonly DisplayTerminalChange[]) => Promise<{
      rows: readonly { id: string; row: ChatRenderItem }[]
      tools: readonly unknown[]
    }>
  locationFor(this: void, id: string): { directory: string; file: string }
  sessionRows: Pick<ReturnType<typeof createSessionRowRam>, "restoreRows" | "isActive">
  idsFor(this: void, owner: string): Set<string>
  /** Public Send admission/flush owner, not a derived user-message heuristic. */
  isSendActive?(this: void, owner: string): boolean
}

/** Owns derived DB checkpoints and in-flight syncs, never the canonical timeline. */
export function createHostHistory({ database, toolDocument, payloadTypes, remoteProjectDelta, locationFor,
  dbRoot, catalogDbPath, repoFor, loadLatestPage, loadPage,
  sessionRows, idsFor, isSendActive, display: { createDisplayProjection, isDisplayTool, isDisplayEvent },
  validation: { error, object, isRenderItem } }: HistoryDependencies) {
  const displaySyncs = new Map<string, Promise<void>>()
  const repairedRevisions = new Map<string, string>()
  const resetDisplayCache = async (owner: ConversationOwner): Promise<void> => {
    const input = locationFor(owner.id)
    const snapshot = await invoke(database, "read_display_cache_version", input)
    if (!object(snapshot) || typeof snapshot.source_revision !== "string"
      || typeof snapshot.mutation_epoch !== "string" || typeof snapshot.terminal_revision !== "string")
      throw error("history", "Missing source history version")
    // Only the derived index is recreated; the event log and Session RAM stay intact.
    await invoke(database, "replace_display_cache", { ...input, revision: snapshot.source_revision,
      rows: [], tools: [], through_position: "0",
      mutation_epoch: snapshot.mutation_epoch, terminal_revision: "0" })
  }
  const syncDisplayCache = async (owner: ConversationOwner): Promise<void> => {
    const input = locationFor(owner.id)
    const readTerminal = async (terminalId: string, commandId: number) => {
      const value = await invoke(database, "read_terminal_stream", { ...input,
        terminal_id: terminalId, command_id: commandId })
      if (!object(value) || typeof value.ansiBase64 !== "string" || typeof value.completed !== "boolean")
        throw error("history", "Database returned invalid terminal history")
      return { ansiBase64: value.ansiBase64, completed: value.completed }
    }
    const projection = (initial: boolean) => createDisplayProjection(owner.id, toolDocument, {
      tool: async identity => {
        if (initial) return null
        const result = await invoke(database, "read_display_cache_tool", { ...input, ...identity })
        if (result === null) return null
        if (!isDisplayTool(result)) throw error("history", "Malformed indexed tool metadata")
        return result
      },
      row: async id => {
        if (initial) return null
        const result = await invoke(database, "read_display_cache_row", { ...input, row_id: id })
        if (result === null) return null
        if (!isRenderItem(result)) throw error("history", "Malformed indexed display row")
        return result
      },
      terminal: readTerminal,
    })
    // A fully indexed log never uses read_all again for ordinary append-only
    // changes. Historical edits explicitly invalidate the checkpoint and
    // require one rebuild; the original event log is never modified here.
    for (;;) {
      const delta = await invoke(database, "read_display_cache_delta", { ...input, limit: 256, payload_types: payloadTypes })
      if (!object(delta) || !Array.isArray(delta.events) || !Array.isArray(delta.terminals)
        || typeof delta.mode !== "string" || typeof delta.cached_position !== "string"
        || typeof delta.mutation_epoch !== "string" || typeof delta.cached_terminal_revision !== "string"
        || typeof delta.terminal_revision !== "string" || typeof delta.latest_position !== "string")
        throw error("history", "Invalid incremental history checkpoint")
      if (delta.mode === "missing" || delta.mode === "rebuild") {
        // Seed only the derived checkpoint; bounded deltas rebuild history
        // in order. No whole-history read or raw event mutation is needed.
        await resetDisplayCache(owner)
        continue
      }
      if (delta.mode !== "delta") throw error("history", "Unknown display cache checkpoint mode")
      if (delta.cached_revision === delta.source_revision
        && delta.cached_terminal_revision === delta.terminal_revision) return
      const builder = remoteProjectDelta ? null : projection(false)
      const sourceEvents: unknown[] = delta.events
      for (const event of sourceEvents) {
        if (!isDisplayEvent(event)) throw error("history", "Invalid incremental event")
        if (builder) await builder.event(event)
      }
      const terminalChanges: DisplayTerminalChange[] = []
      for (const change of delta.terminals) {
        if (!object(change) || typeof change.terminal_id !== "string"
          || typeof change.command_id !== "number" || typeof change.revision !== "string")
          throw error("history", "Invalid terminal cache mutation")
        terminalChanges.push({ terminal_id: change.terminal_id,
          command_id: change.command_id, revision: change.revision })
      }
      if (builder) for (const change of terminalChanges) await builder.terminal(change)
      const built = remoteProjectDelta
        ? await remoteProjectDelta(owner.id, sourceEvents, terminalChanges)
        : builder!.changes()
      const lastEvent: unknown = delta.events.at(-1)
      const through = object(lastEvent) && (typeof lastEvent.row_position === "bigint"
        || typeof lastEvent.row_position === "number") ? String(lastEvent.row_position) : delta.cached_position
      await invoke(database, "apply_display_cache_delta", { ...input,
        expected_position: delta.cached_position, through_position: through,
        mutation_epoch: delta.mutation_epoch,
        expected_terminal_revision: delta.cached_terminal_revision,
        through_terminal_revision: terminalChanges.at(-1)?.revision ?? delta.cached_terminal_revision,
        event_count: delta.events.length, terminal_count: terminalChanges.length,
        rows: built.rows, tools: built.tools })
    }
  }
  const ensureDisplayCache = (owner: ConversationOwner): Promise<void> => {
    const existing = displaySyncs.get(owner.id)
    if (existing) return existing
    const promise = syncDisplayCache(owner)
    displaySyncs.set(owner.id, promise)
    void promise.finally(() => {
      if (displaySyncs.get(owner.id) === promise) displaySyncs.delete(owner.id)
    }).catch(() => undefined)
    return promise
  }
  const repairHistoricalDurations = async (owner: ConversationOwner): Promise<void> => {
    // Never infer completion from an active native/proven-prefix Session. A
    // cold/idle Host may repair only Sends that have DB-backed end evidence.
    const busy = () => sessionRows.isActive(owner.id) || isSendActive?.(owner.id) === true
    if (busy()) return
    const input = locationFor(owner.id)
    const version = await invoke(database, "read_display_cache_version", input)
    if (!object(version) || typeof version.source_revision !== "string"
      || typeof version.cached_revision !== "string"
      || typeof version.mutation_epoch !== "string"
      || typeof version.terminal_revision !== "string"
      || version.source_revision !== version.cached_revision
      || version.terminal_revision !== version.cached_terminal_revision) return
    if (busy()) return
    const revision = [version.source_revision, version.mutation_epoch, version.terminal_revision].join(":")
    if (repairedRevisions.get(owner.id) === revision) return
    // An earlier release could seal a Send merely because another user row
    // followed it. Revoke those unsafe legacy receipts/cache rows even when
    // there is NO valid completed Send in this database yet.
    await invoke(database, "materialize_legacy_send_history", {
      ...input, source_revision: version.source_revision, entries: [],
    })
    let after: string | null = null
    do {
      if (busy()) return
      const result: unknown = await invoke(database, "read_legacy_send_candidates", {
        ...input, limit: 64,
        ...(after === null ? {} : { after_user_position: BigInt(after) }),
      })
      if (!object(result) || result.source_revision !== version.source_revision
        || !Array.isArray(result.candidates)
        || result.next_after !== null && typeof result.next_after !== "string")
        throw error("history", "Invalid persisted legacy Send evidence")
      const entries: { proof: Record<string, unknown>; row_id: string; row: ChatRenderItem }[] = []
      for (const proof of result.candidates) {
        if (!object(proof) || typeof proof.send_id !== "string"
          || typeof proof.user_position !== "string"
          || typeof proof.first_ai_at_ms !== "number"
          || typeof proof.send_started_at_ms !== "number"
          || typeof proof.session_ended_at_ms !== "number")
          throw error("history", "Invalid DB-backed Send completion")
        const rowId = sessionDurationRowId(owner.id, proof.send_id)
        entries.push({ proof, row_id: rowId, row: {
          id: rowId, type: "session_duration", sendId: proof.send_id,
          firstAiRowAtMs: proof.first_ai_at_ms,
          sessionEndedAtMs: proof.session_ended_at_ms,
          sendStartedAtMs: proof.send_started_at_ms,
        } })
      }
      if (entries.length)
        {
          if (busy()) return
          await invoke(database, "materialize_legacy_send_history", {
            ...input, source_revision: version.source_revision, entries,
          })
        }
      if (result.next_after !== null && (after === result.next_after || !/^\d+$/.test(result.next_after)))
        throw error("history", "Legacy Send repair cursor failed to advance")
      after = result.next_after
    } while (after !== null)
    repairedRevisions.set(owner.id, revision)
  }
  const readDisplayPage = async (owner: ConversationOwner,
    direction: "latest" | "older" | "newer", anchorId?: string,
    currentPage?: IndexedPageCursor) => {
    await ensureDisplayCache(owner)
    await repairHistoricalDurations(owner)
    // DB-only SDK owns the keyset SELECT; the Host alone owns projection
    // materialization, historical repairs, RAM hydration and viewport policy.
    const repo = repoFor(owner)
    const read = () => direction === "latest"
      ? loadLatestPage(owner.id, repo, dbRoot, catalogDbPath)
      : loadPage(owner.id, repo,
        currentPage ?? { firstRowId: anchorId ?? "", lastRowId: anchorId ?? "" },
        direction === "older" ? "old" : "new", dbRoot, catalogDbPath)
    let raw = await read()
    // A new event may commit after the durable checkpoint and before the
    // page SELECT. Catch up the observed suffix once; if the writer continues,
    // the returned page is an explicit consistent prefix and pending live
    // render updates are merged after the page batch.
    if (raw.caughtUp === false) {
      await ensureDisplayCache(owner)
      await repairHistoricalDurations(owner)
      raw = await read()
    }
    if (!object(raw) || !Array.isArray(raw.rows)
      || typeof raw.hasOld !== "boolean" || typeof raw.hasNew !== "boolean")
      throw error("history", "Invalid display page projection")
    // The previous ResultView adapter discarded images when building row_json,
    // even though the indexed tool result retained them. Detect only that known
    // stale shape: failed/legacy results with no image parts need no rebuild.
    let staleImages = false
    for (const entry of raw.rows) {
      if (!object(entry) || !object(entry.row)) continue
      const row = entry.row
      if (row.type !== "tool" || row.name !== "view_image" || !object(row.payload)
        || row.payload.success !== true || row.payload.images !== undefined
        || typeof row.sendId !== "string" || typeof row.callId !== "string") continue
      const tool = await invoke(database, "read_display_cache_tool", { ...locationFor(owner.id),
        run_id: row.sendId, call_id: row.callId })
      if (object(tool) && tool.id === row.id && object(tool.result)
        && Array.isArray(tool.result.images) && tool.result.images.length > 0) {
        staleImages = true
        break
      }
    }
    // Old derived cache rows predate timestampMs. Reproject from the existing
    // DB event timestamps once, instead of fabricating a render-time date.
    if (staleImages || raw.rows.some((entry: unknown) => object(entry) && object(entry.row)
      && entry.row.type === "user" && entry.row.timestampMs === undefined)) {
      await resetDisplayCache(owner)
      await ensureDisplayCache(owner)
      raw = await read()
      if (!object(raw) || !Array.isArray(raw.rows)
        || typeof raw.hasOld !== "boolean" || typeof raw.hasNew !== "boolean")
        throw error("history", "Invalid rebuilt display page")
    }
    const rows: ChatRenderItem[] = []
    const ordinals: bigint[] = []
    const entries: unknown[] = raw.rows
    const sealedIds = [...new Set(entries.flatMap((entry: unknown) =>
      object(entry) && object(entry.row) && entry.row.type === "session_duration"
        && typeof entry.row.sendId === "string" ? [entry.row.sendId] : []))]
    const sendStates = sealedIds.length
      ? await invoke(database, "read_send_states", { ...locationFor(owner.id), send_ids: sealedIds }) : {}
    if (!object(sendStates)) throw error("history", "Invalid persisted Send completion metadata")
    for (const item of entries) {
      if (!object(item) || !isRenderItem(item.row) || item.id !== item.row.id)
        throw error("history", "Invalid display row identity")
      let row = item.row
      if (row.type === "session_duration") {
        const state = sendStates[row.sendId]
        if (!object(state) || typeof state.sealed !== "boolean"
          || state.feedback !== null && state.feedback !== "like" && state.feedback !== "dislike")
          throw error("history", "Invalid persisted Send state")
        if (state.sealed)
          row = { ...row, finalized: true, rating: state.feedback } as ChatRenderItem
      }
      rows.push(row)
      if (typeof item.ordinal !== "string" || !/^[0-9]+$/.test(item.ordinal))
        throw error("history", "Invalid display row ordinal")
      ordinals.push(BigInt(item.ordinal))
    }
    // The DB page warms the SAME ordered backend RAM buffer as native events.
    // Existing resident row IDs win over stale durable snapshots.
    await sessionRows.restoreRows(owner.id, rows, direction, ordinals)
    for (const row of rows) if (row.id) idsFor(owner.id).add(row.id)
    return { rows, has_older: raw.hasOld, has_newer: raw.hasNew }
  }
  return { displaySyncs, readDisplayPage, ensureDisplayCache }
}
