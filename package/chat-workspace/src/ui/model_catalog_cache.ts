import { object, error, type Bootstrap, type BootstrapWire, type HostEvent, type Model } from "../protocol.public.js"

/** UI-owned, in-memory model snapshot. Lives across Chat Workspace React
 * mounts and conversation opens in the same renderer; never persisted. */
export function createUiModelCatalogCache() {
  let entry: { token: string; models: Model[]; revision: number } | null = null
  return {
    token(): string | undefined { return entry?.token },
    current() { return entry },
    accept(event: HostEvent): Model[] | null {
      if (event.type !== "model_catalog") return null
      if (!event.modelCatalogToken) { entry = null; return event.models }
      // A late SSE message from the same backend cannot revert newer state.
      if (entry && entry.token === event.modelCatalogToken) return entry.models
      if (entry && event.revision < entry.revision) return entry.models
      entry = { token: event.modelCatalogToken, revision: event.revision, models: event.models }
      return entry.models
    },
    hydrate(value: unknown): Bootstrap {
      if (!object(value)) throw error("bootstrap", "Invalid Chat Workspace bootstrap envelope")
      const wire = value as BootstrapWire
      const token = wire.modelCatalogToken
      if (Array.isArray(wire.models)) {
        if (typeof token === "string") {
          if (!entry || entry.token !== token) entry = {
            token, models: wire.models, revision: wire.modelCatalogRevision ?? 0,
          }
          return { ...wire, models: entry.models }
        }
        // Older transport implementations always transmit a complete list.
        return { ...wire, models: wire.models }
      }
      if (typeof token !== "string" || !entry || entry.token !== token)
        throw error("bootstrap", "Chat Workspace model cache is out of sync")
      return { ...wire, models: entry.models }
    },
  }
}
