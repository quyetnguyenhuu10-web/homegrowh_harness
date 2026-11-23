import { randomUUID } from "node:crypto"
import type { Model, ActiveModelSelection, HostEvent, ProtocolError, ExtensionModelRegistration } from "@hh/desktop-protocol/types"
import { createOwnedModelRegistry } from "./model_registry.js"
import { createCachedModelHandle, type CachedModelPort } from "./model_catalog_cache.js"

/** Chat Workspace Backend owns the catalog delivered to Composer. Native
 * Session supplies settings.toml models through this narrow capability; no
 * duplicate TOML parser, provider registration or Session runtime is created. */
type ModelConfig = { runtimePath: string }
type ConversationOwner = { id: string; directory: string; chat_vendor?: { extension_id: string } }
type Validation = {
  error(operation: string, message: string, data?: unknown[]): ProtocolError
  object(value: unknown): value is Record<string, unknown>
  normalizeError(value: unknown, context: { source: string; operation: string; data?: unknown[] }): ProtocolError
}
function tokenProfile(protocols: unknown, protocolId: string, { error, object }: Validation): { vendor: string } {
  if (!object(protocols) || !object(protocols.protocols))
    throw error("token_profile", "Invalid protocol registry")
  const protocol = protocols.protocols[protocolId]
  if (!object(protocol) || typeof protocol.transport_provider !== "string" || !object(protocol.request)
    || typeof protocol.request.endpoint !== "string")
    throw error("token_profile", "Unknown or invalid protocol ID", [{ protocolId }])
  return { vendor: protocol.transport_provider }
}
async function invoke<Failure extends object>(plugin: CachedModelPort<Failure>, name: string,
  input: Record<string, unknown>): Promise<unknown> {
  const result = await plugin.invoke(name, input)
  if (result.error !== null) throw result.error
  return result.value
}

/** The cached model handle already consumes this exact Session capability. */
export type ModelPolicyPort = {
  validateActiveModel(selection: ActiveModelSelection, models: readonly { model_id: string;
    reasoning_efforts: readonly string[] }[], validation: {
      error(operation: string, message: string, data?: unknown[]): ProtocolError
      object(value: unknown): value is Record<string, unknown>
      normalizeError(value: unknown, context: { source: string; operation: string; data?: unknown[] }): ProtocolError
    }): ActiveModelSelection
  readActiveModel(directory: string, validation: {
    error(operation: string, message: string, data?: unknown[]): ProtocolError
    object(value: unknown): value is Record<string, unknown>
    normalizeError(value: unknown, context: { source: string; operation: string; data?: unknown[] }): ProtocolError
  }): Promise<ActiveModelSelection | null>
  writeActiveModel(directory: string, selection: ActiveModelSelection, validation: {
    error(operation: string, message: string, data?: unknown[]): ProtocolError
    object(value: unknown): value is Record<string, unknown>
    normalizeError(value: unknown, context: { source: string; operation: string; data?: unknown[] }): ProtocolError
  }): Promise<void>
}
/** Owns model catalog revisions, extension definitions and ordered selections.
 * Host alone authorizes registration and decides when active Sends allow changes. */
export async function createHostModels<Failure extends object>(config: ModelConfig,
  modelPlugin: CachedModelPort<Failure>,
  protocols: unknown, emit: (event: HostEvent) => void,
  validation: { error(operation: string, message: string, data?: unknown[]): ProtocolError;
    object(value: unknown): value is Record<string, unknown>;
    normalizeError(value: unknown, context: { source: string; operation: string; data?: unknown[] }): ProtocolError },
  workspaceModels?: { readActiveModel(id: string): Promise<ActiveModelSelection | null>;
    writeActiveModel(id: string, selection: ActiveModelSelection): Promise<void> },
  modelPolicy?: ModelPolicyPort) {
  const { error, object } = validation
  if (!modelPolicy) throw error("bootstrap", "Chat Workspace model validation policy is required")
  const { readActiveModel, validateActiveModel, writeActiveModel } = modelPolicy
  const model = (value: unknown): value is Model =>
    object(value) && typeof value.model_id === "string" && typeof value.name === "string"
      && typeof value.provider === "string" && Array.isArray(value.reasoning_efforts)
      && value.reasoning_efforts.every((effort: unknown) => typeof effort === "string")
  const readStaticModels = async (): Promise<Model[]> => {
    const latest: unknown = await invoke(modelPlugin, "list_models", { runtime_config_path: config.runtimePath })
    if (!Array.isArray(latest) || !latest.every(model))
      throw error("list_models", "Session returned an invalid model catalog")
    // Do not retain a mutable array owned by the model plugin.
    return structuredClone(latest)
  }
  let modelsRaw = await readStaticModels()
  const activeRaw = await invoke(modelPlugin, "get_active_model", { runtime_config_path: config.runtimePath })
  if (!model(activeRaw)) throw error("bootstrap", "Invalid active Session model")
  // Credential locators stay in the backend; UI only receives menu fields.
  const staticModels = modelsRaw.map(item => ({ model_id: item.model_id, provider: item.provider, name: item.name,
    context_limit: item.context_limit, reasoning_efforts: item.reasoning_efforts, reasoning_effort: item.reasoning_effort,
    multimodal: item.multimodal }))
  const extensionModels = createOwnedModelRegistry(protocolId => tokenProfile(protocols, protocolId, validation).vendor,
    { error, object })
  let models: Model[] = [...staticModels]
  let modelsFingerprint = JSON.stringify(models)
  let modelRevision = 0
  let modelCatalogToken = randomUUID()
  let modelConfigTail = Promise.resolve()
  const reloadModels = async (refreshStatic = false) => {
    // The model plugin is consulted once per app lifetime, unless the Host
    // explicitly requests a refresh. Extension install/uninstall only needs to
    // merge its RAM-owned definitions with this stable static snapshot.
    if (refreshStatic) {
      modelsRaw = await readStaticModels()
    }
    const staticCatalog = modelsRaw.map(item => ({ model_id: item.model_id, provider: item.provider, name: item.name,
      context_limit: item.context_limit, reasoning_efforts: item.reasoning_efforts, reasoning_effort: item.reasoning_effort,
      multimodal: item.multimodal }))
      .filter(item => !extensionModels.owns(item.model_id))
    const owned = extensionModels.entries().map(({ extensionId, model: item }) => ({
      extension_id: extensionId,
      model_id: item.model_id, provider: tokenProfile(protocols, item.protocol_id, validation).vendor,
      name: item.name, context_limit: item.context_limit,
      reasoning_efforts: item.reasoning_efforts, reasoning_effort: item.reasoning_effort, multimodal: item.multimodal,
    }))
    const next = [...staticCatalog, ...owned]
    const fingerprint = JSON.stringify(next)
    if (fingerprint !== modelsFingerprint) {
      models = next
      modelsFingerprint = fingerprint
      modelCatalogToken = randomUUID()
      emit({ type: "model_catalog", models, revision: ++modelRevision, modelCatalogToken })
    }
    return { models, revision: modelRevision }
  }
  const modelConfig = <T>(fn: () => Promise<T>): Promise<T> => {
    const task = modelConfigTail.then(fn)
    modelConfigTail = task.then(() => undefined, () => undefined)
    return task
  }
  // Registration and the UI model/reasoning projection are Workspace Backend
  // operations. Chat itself fences unregister against in-flight Send jobs.
  const reserveNamespaces = (namespaces: readonly { extensionId: string; prefixes: string[] }[]) =>
    modelConfig(async () => {
      extensionModels.reserve(namespaces)
      await reloadModels()
      return { reserved: namespaces.length }
    })
  const registerExtension = (extensionId: string, definitions: readonly ExtensionModelRegistration[], prefixes?: string[]) =>
    modelConfig(async () => {
      const result = extensionModels.register(extensionId, definitions, prefixes)
      await reloadModels()
      return result
    })
  const unregisterExtension = (extensionId: string, hasActiveSessions: () => boolean) =>
    modelConfig(async () => {
      if (hasActiveSessions()) throw error("models_unregister", "Cannot unregister models while a Session is active")
      const removed = extensionModels.unregister(extensionId)
      await reloadModels()
      return { removed }
    })
  const refreshCatalog = () => modelConfig(() => reloadModels(true))
  const bootstrapCatalog = (knownToken?: string) => ({
    ...(knownToken === modelCatalogToken ? {} : { models }),
    modelCatalogToken, modelCatalogRevision: modelRevision,
    activeModelId: activeRaw.model_id,
  })
  const modelWrites = new Map<string, Promise<void>>()
  const modelWire = { error, object, normalizeError: validation.normalizeError }
  const defaultModel = validateActiveModel({ model_id: activeRaw.model_id,
    ...(activeRaw.reasoning_effort === undefined
      ? (activeRaw.reasoning_efforts[0] === undefined ? {} : { reasoning_effort: activeRaw.reasoning_efforts[0] })
      : { reasoning_effort: activeRaw.reasoning_effort }) }, models, modelWire)
  const modelsFor = (owner: ConversationOwner) => owner.chat_vendor
    ? models.filter(model => model.extension_id === owner.chat_vendor!.extension_id) : models
  const validateModel = (owner: ConversationOwner, selection: ActiveModelSelection) =>
    validateActiveModel(selection, modelsFor(owner), modelWire)
  const saveModel = (owner: ConversationOwner, selection: ActiveModelSelection): Promise<void> => {
    const valid = validateActiveModel(selection, modelsFor(owner), modelWire)
    // All choices, including extension model IDs and reasoning, belong to the
    // conversation's durable file. Never persist provider definitions or credentials.
    const previous = modelWrites.get(owner.id)
    const pending = (previous ?? Promise.resolve()).catch(() => undefined)
      .then(() => workspaceModels ? workspaceModels.writeActiveModel(owner.id, valid)
        : writeActiveModel(owner.directory, valid, modelWire))
    modelWrites.set(owner.id, pending)
    void pending.finally(() => {
      if (modelWrites.get(owner.id) === pending) modelWrites.delete(owner.id)
    }).catch(() => undefined)
    return pending
  }
  const openModel = async (owner: ConversationOwner): Promise<ActiveModelSelection> => {
    await modelWrites.get(owner.id)
    // Opening is read-only: no initialization writes and no persisted fallback.
    // Re-read on every conversation selection rather than retaining a RAM copy.
    const stored = workspaceModels
      ? await workspaceModels.readActiveModel(owner.id)
      : await readActiveModel(owner.directory, modelWire)
    if (owner.chat_vendor) {
      // Missing vendors/models retain the saved ID and history. No silent switch.
      if (stored !== null) return stored
      const first = modelsFor(owner)[0]
      return first ? { model_id: first.model_id,
        ...((first.reasoning_effort ?? first.reasoning_efforts[0]) === undefined ? {}
          : { reasoning_effort: first.reasoning_effort ?? first.reasoning_efforts[0] }) }
        : { model_id: "" }
    }
    if (stored === null || !models.some(item => item.model_id === stored.model_id)) return defaultModel
    return validateActiveModel(stored, models, modelWire)
  }
  const cachedModelPlugin = createCachedModelHandle(modelPlugin, () => modelsRaw, config.runtimePath)
  return {
    extensionModels, modelConfig, reloadModels, modelWrites,
    reserveNamespaces, registerExtension, unregisterExtension, refreshCatalog, bootstrapCatalog,
    saveModel, openModel, validateModel, modelsFor, cachedModelPlugin,
    get models() { return models },
    get activeModelId() { return activeRaw.model_id },
    get modelRevision() { return modelRevision },
    get modelCatalogToken() { return modelCatalogToken },
  }
}
