import type { ResyncSnapshotIdentity, ResyncTrackedEvent, ResyncChanges } from "./types.js"
export type { ResyncChanges } from "./types.js";

/** Focus and SSE reconnection both request catch-up. The live SSE stream must
 * never wait on SQLite/network reads: track concurrent updates and let the
 * renderer protect them from a late snapshot instead. */

/** Focus and SSE reconnection both request catch-up. The live SSE stream must
 * never wait on SQLite/network reads: track concurrent updates and let the
 * renderer protect them from a late snapshot instead. */
export function createResyncController<E extends ResyncTrackedEvent, S extends ResyncSnapshotIdentity>(options: {
  current(): { owner: string; viewId: string } | null
  request(conversationId: string, viewId: string): Promise<S | null>
  apply(snapshot: S, changes: ResyncChanges): void
  receive(event: E): void
  report(cause: unknown): void
}) {
  let disposed = false, running = false, requested = false
  let reading: { owner: string; viewId: string; changes: {
    rows: Set<string>; structural: boolean; activities: Set<string>;
    status: boolean; persistence: boolean; usage: boolean; catalog: boolean
  } } | null = null
  const receive = (event: E) => {
    if (disposed) return
    if (event.type === "resync_required") { resync(); return }
    const active = reading
    if (active) {
      const target = active.changes
      if (event.type === "render" && event.conversationId === active.owner
        && event.viewId === active.viewId && event.change) {
        const mutations = event.change.type === "batch" ? event.change.mutations : [event.change]
        for (const mutation of mutations) {
          if (mutation.type === "update") target.rows.add(mutation.id)
          else if (mutation.type === "append" || mutation.type === "prepend") {
            for (const row of mutation.items) if (row.id) target.rows.add(row.id)
          } else target.structural = true
        }
      }
      if (event.type === "activity" && event.activity?.conversationId === active.owner)
        target.activities.add(event.activity.sendId)
      if (event.type === "status" && event.conversationId === active.owner) target.status = true
      if (event.type === "persistence" && event.conversationId === active.owner) target.persistence = true
      if (event.type === "context_usage" && event.conversationId === active.owner) target.usage = true
      if (event.type === "catalog") target.catalog = true
    }
    options.receive(event)
  }
  const resync = () => {
    if (disposed || !options.current()) return
    requested = true
    if (running) return
    running = true
    void (async () => {
      try {
        while (true) {
          if (!requested || disposed) break
          requested = false
          const view = options.current()
          if (!view) break
          const changes = { rows: new Set<string>(), structural: false, activities: new Set<string>(),
            status: false, persistence: false, usage: false, catalog: false }
          reading = { owner: view.owner, viewId: view.viewId, changes }
          try {
            const snapshot = await options.request(view.owner, view.viewId)
            const current = options.current()
            if (!disposed && snapshot && current?.owner === view.owner && current.viewId === view.viewId)
              options.apply(snapshot, changes)
          } catch (cause) { if (!disposed) options.report(cause) }
          finally { reading = null }
        }
      } finally {
        running = false
        if (requested && !disposed) resync()
      }
    })()
  }
  return { receive, resync, dispose() { disposed = true; requested = false; reading = null } }
}
