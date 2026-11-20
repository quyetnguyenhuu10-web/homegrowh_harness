// @shared-leaf-reason: The renderer transport and legacy model-cache entry must
// share the exact same snapshot factory so bootstrap and SSE reconcile by token.
// @shared-leaf-alternatives: Duplicating cache policy would diverge token/revision
// identity; both owners now supply the exact Public error/object operations.

type CacheWire<Model> = {
  modelCatalogToken?: string
  modelCatalogRevision?: number
  models?: Model[]
}
export type ModelCacheProtocol = {
  error(operation: string, message: string, data?: unknown[]): unknown
  object(value: unknown): value is Record<string, unknown>
}

/** UI-owned, in-memory model snapshot. Lives across Chat Workspace React
 * mounts and conversation opens in the same renderer; never persisted.
 * Public transports provide protocol operations; no Public runtime dependency. */
export function createModelCatalogCache<Model, Wire extends CacheWire<Model>,
  Bootstrap extends { models: Model[] }, Event extends { type: string }>(
  { object, error }: ModelCacheProtocol) {
  let entry: { token: string; models: Model[]; revision: number } | null = null
  return {
    token(): string | undefined { return entry?.token },
    current() { return entry },
    accept(event: Event): Model[] | null {
      if (event.type !== "model_catalog") return null
      const catalog = event as Event & { modelCatalogToken?: string; models: Model[]; revision: number }
      if (!catalog.modelCatalogToken) { entry = null; return catalog.models }
      // A late SSE message from the same backend cannot revert newer state.
      if (entry && entry.token === catalog.modelCatalogToken) return entry.models
      if (entry && catalog.revision < entry.revision) return entry.models
      entry = { token: catalog.modelCatalogToken, revision: catalog.revision, models: catalog.models }
      return entry.models
    },
    hydrate(value: unknown): Bootstrap {
      if (!object(value)) throw error("bootstrap", "Invalid Chat Workspace bootstrap envelope")
      const wire = value as Wire
      const token = wire.modelCatalogToken
      if (Array.isArray(wire.models)) {
        if (typeof token === "string") {
          if (!entry || entry.token !== token) entry = {
            token, models: wire.models, revision: wire.modelCatalogRevision ?? 0,
          }
          return { ...wire, models: entry.models } as unknown as Bootstrap
        }
        // Older transport implementations always transmit a complete list.
        return { ...wire, models: wire.models } as unknown as Bootstrap
      }
      if (typeof token !== "string" || !entry || entry.token !== token)
        throw error("bootstrap", "Chat Workspace model cache is out of sync")
      return { ...wire, models: entry.models } as unknown as Bootstrap
    },
  }
}
