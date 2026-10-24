import { error, object, type ExtensionModelRegistration } from "../protocol.public.js"

/** Pure in-memory model ownership. Extension instances hold the definitions;
 * Host alone authorizes transfer to this registry. No filesystem operations. */
export function createExtensionModelRegistry(validateEndpoint: (url: string) => string) {
  const owners = new Map<string, Map<string, ExtensionModelRegistration>>()
  const claims = new Map<string, readonly string[]>()
  const validId = (id: string) => /^[a-z][a-z0-9-]{0,79}$/.test(id)
  const claimedBy = (modelId: string) => [...claims].find(([, prefixes]) =>
    prefixes.some(prefix => modelId.startsWith(prefix)))?.[0]
  return {
    reserve(declarations: readonly { extensionId: string; prefixes: string[] }[]) {
      const next = new Map<string, readonly string[]>()
      for (const declaration of declarations) {
        if (!object(declaration) || typeof declaration.extensionId !== "string"
          || !validId(declaration.extensionId) || next.has(declaration.extensionId)
          || !Array.isArray(declaration.prefixes) || !declaration.prefixes.length
          || declaration.prefixes.length > 16 || !declaration.prefixes.every(prefix =>
            typeof prefix === "string" && /^[a-z0-9-]+\/$/.test(prefix)))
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
    register(extensionId: string, definitions: readonly ExtensionModelRegistration[]) {
      if (!claims.has(extensionId) || !Array.isArray(definitions) || !definitions.length || definitions.length > 32)
        throw error("models_register", "Extension has no authorized model namespace")
      const staged = new Map<string, ExtensionModelRegistration>()
      for (const model of definitions) {
        if (model === null || typeof model !== "object" || Array.isArray(model)
          || typeof model.model_id !== "string"
          || claimedBy(model.model_id) !== extensionId
          || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/.test(model.model_id)
          || staged.has(model.model_id) || typeof model.name !== "string" || !model.name.trim()
          || typeof model.credential_id !== "string" || !/^[\w./-]+$/.test(model.credential_id)
          || typeof model.active_endpoint !== "string"
          || !Number.isSafeInteger(model.context_limit) || model.context_limit <= 0
          || !Number.isSafeInteger(model.compact_threshold) || model.compact_threshold <= 0
          || model.compact_threshold >= model.context_limit
          || typeof model.include_thinking_in_history !== "boolean"
          || !Array.isArray(model.reasoning_efforts)
          || !model.reasoning_efforts.every((effort: unknown) => typeof effort === "string" && /^[a-z]+$/.test(effort))
          || model.reasoning_effort !== undefined && !model.reasoning_efforts.includes(model.reasoning_effort)
          || model.multimodal !== undefined && (!Array.isArray(model.multimodal)
            || !model.multimodal.every((mode: unknown) => typeof mode === "string"
              && ["image", "audio", "video"].includes(mode))))
          throw error("models_register", "Invalid owned model definition")
        validateEndpoint(model.active_endpoint)
        staged.set(model.model_id, { ...model, reasoning_efforts: [...model.reasoning_efforts],
          ...(model.multimodal ? { multimodal: [...model.multimodal] } : {}) })
      }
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
