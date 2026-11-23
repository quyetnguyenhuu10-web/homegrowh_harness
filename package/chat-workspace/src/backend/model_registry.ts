import type { ExtensionModelRegistration as OwnedModelDefinition } from "@hh/desktop-protocol/types"

/** Host/Public inject the exact protocol validation/error operations. The
 * registry keeps only its own state and cannot import the Public runtime. */
export type ModelRegistryProtocol = {
  error(operation: string, message: string, data?: unknown[]): unknown
  object(value: unknown): value is Record<string, unknown>
}

/** Pure in-memory model ownership. Extension instances hold the definitions;
 * Host alone authorizes transfer to this registry. No filesystem operations. */
export function createOwnedModelRegistry(validateProtocol: (protocolId: string) => string,
  { error, object }: ModelRegistryProtocol) {
  const owners = new Map<string, Map<string, OwnedModelDefinition>>()
  const claims = new Map<string, readonly string[]>()
  const validId = (id: string) => /^[a-z][a-z0-9-]{0,79}$/.test(id)
  const claimedBy = (modelId: string) => [...claims].find(([, prefixes]) =>
    prefixes.some(prefix => modelId.startsWith(prefix)))?.[0]
  const validPrefixes = (prefixes: unknown): prefixes is string[] =>
    Array.isArray(prefixes) && prefixes.length > 0 && prefixes.length <= 16
    && prefixes.every(prefix => typeof prefix === "string" && /^[a-z0-9-]+\/$/.test(prefix))
  return {
    reserve(declarations: readonly { extensionId: string; prefixes: string[] }[]) {
      const next = new Map<string, readonly string[]>()
      for (const declaration of declarations) {
        if (!object(declaration) || typeof declaration.extensionId !== "string"
          || !validId(declaration.extensionId) || next.has(declaration.extensionId)
          || !validPrefixes(declaration.prefixes))
          throw error("models_reserve", "Invalid model namespace declaration")
        next.set(declaration.extensionId, [...declaration.prefixes])
      }
      const entries = [...next]
      for (let i = 0; i < entries.length; i++)
        for (let j = i + 1; j < entries.length; j++)
          if (entries[i]![1].some(a => entries[j]![1].some(b => a.startsWith(b) || b.startsWith(a))))
            throw error("models_reserve", "Conflicting model namespace ownership")
      claims.clear()
      for (const [id, prefixes] of next) claims.set(id, prefixes)
      owners.clear()
    },
    register(extensionId: string, definitions: readonly OwnedModelDefinition[], namespacePrefixes?: string[]) {
      // Chat's Host-only API is the authorized entrypoint for this registry.
      // An extension published AFTER startup is not in the
      // original reserve snapshot: authorize its declared prefixes atomically
      // with registration, without clearing existing owners or granting a
      // namespace when its model definitions fail validation.
      const existing = claims.get(extensionId)
      const newClaim = existing === undefined && namespacePrefixes !== undefined
      if (newClaim && (!validId(extensionId) || !validPrefixes(namespacePrefixes)
        || new Set(namespacePrefixes).size !== namespacePrefixes.length
        || [...claims.values()].some(current => current.some(a =>
          namespacePrefixes.some(b => a.startsWith(b) || b.startsWith(a))))))
        throw error("models_register", "Conflicting or invalid model namespace ownership")
      if (existing && namespacePrefixes !== undefined &&
        (!validPrefixes(namespacePrefixes) || existing.length !== namespacePrefixes.length
          || !existing.every(prefix => namespacePrefixes.includes(prefix))))
        throw error("models_register", "Extension cannot change an authorized model namespace")
      if ((!existing && !newClaim) || !Array.isArray(definitions)
        || !definitions.length || definitions.length > 32)
        throw error("models_register", "Extension has no authorized model namespace")
      const staged = new Map<string, OwnedModelDefinition>()
      const providerTransports = new Map<string, string>()
      for (const model of definitions) {
        if (model === null || typeof model !== "object" || Array.isArray(model)
          || typeof model.model_id !== "string"
          || (existing ? claimedBy(model.model_id) !== extensionId
            : !namespacePrefixes!.some(prefix => model.model_id.startsWith(prefix)))
          || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/.test(model.model_id)
          || staged.has(model.model_id) || typeof model.name !== "string" || !model.name.trim()
          || typeof model.credential_id !== "string" || !/^[\w./-]+$/.test(model.credential_id)
          || !model.credential_id.startsWith(extensionId + "/")
          || typeof model.active_endpoint !== "string"
          || model.provider_id !== extensionId
          || typeof model.protocol_id !== "string" || !/^[a-z][a-z0-9_]*$/.test(model.protocol_id)
          || model.transport_id !== "http_sse"
          || !Number.isSafeInteger(model.context_limit) || model.context_limit <= 0
          || !Number.isSafeInteger(model.compact_threshold) || model.compact_threshold <= 0
          || model.compact_threshold >= model.context_limit
          || typeof model.include_thinking_in_history !== "boolean"
          || model.transcript !== undefined && typeof model.transcript !== "boolean"
          || !Array.isArray(model.reasoning_efforts)
          || !model.reasoning_efforts.every((effort: unknown) => typeof effort === "string" && /^[a-z]+$/.test(effort))
          || model.reasoning_effort !== undefined && !model.reasoning_efforts.includes(model.reasoning_effort)
          || model.multimodal !== undefined && (!Array.isArray(model.multimodal)
            || !model.multimodal.every((mode: unknown) => typeof mode === "string"
              && ["image", "audio", "video"].includes(mode))))
          throw error("models_register", "Invalid owned model definition")
        let endpoint: URL
        try { endpoint = new URL(model.active_endpoint) }
        catch { throw error("models_register", "Invalid owned model endpoint") }
        if (!["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password)
          throw error("models_register", "Invalid owned model endpoint")
        validateProtocol(model.protocol_id)
        const earlier = providerTransports.get(model.provider_id)
        if (earlier && earlier !== model.transport_id)
          throw error("models_register", "Conflicting extension provider transport")
        providerTransports.set(model.provider_id, model.transport_id)
        staged.set(model.model_id, { ...model, reasoning_efforts: [...model.reasoning_efforts],
          ...(model.multimodal ? { multimodal: [...model.multimodal] } : {}) })
      }
      if (newClaim) claims.set(extensionId, [...namespacePrefixes!])
      owners.set(extensionId, staged)
      return { extensionId, models: staged.size }
    },
    unregister(extensionId: string) { return owners.delete(extensionId) },
    owns(modelId: string) { return claimedBy(modelId) !== undefined },
    get(modelId: string) {
      const value = owners.get(claimedBy(modelId) ?? "")?.get(modelId)
      return value && { ...value, reasoning_efforts: [...value.reasoning_efforts],
        ...(value.multimodal ? { multimodal: [...value.multimodal] } : {}) }
    },
    entries() {
      return [...owners].flatMap(([extensionId, models]) => [...models.values()].map(model =>
        ({ extensionId, model: { ...model, reasoning_efforts: [...model.reasoning_efforts],
          ...(model.multimodal ? { multimodal: [...model.multimodal] } : {}) } })))
    },
  }
}
