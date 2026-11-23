import { expect, test } from "bun:test"
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { createConversationStore } from "../../lib/conversation-store/dist/index.js"
import { createDesktopHost } from "./legacy_host_fixture.js"
import { createCachedModelHandle } from "../../package/chat-workspace/src/backend/model_catalog_cache.js"
import { createModelCatalogCache } from "../../package/chat-workspace/src/ui/model_catalog_cache.shared_leaf.js"
import { error, object, type BootstrapWire } from "../../package/chat-workspace/src/protocol.public.js"
import { readConfig } from "../src/backend/config.js"
import type { PluginHandle, PluginRegistry } from "../../package/chat-workspace/internal/session/dist/session.public.js"
import type { Bootstrap, HostEvent, Model } from "@hh/desktop-protocol"

const root = resolve(import.meta.dir, "../..")
const grant = "model-catalog-test-grant"
const baseModel = (name = "Static A"): Model => ({
  model_id: "static-a", provider: "openai", name, context_limit: 16000,
  reasoning_efforts: ["low"], reasoning_effort: "low",
})
const extensionModel = {
  model_id: "codex/test", name: "Extension model", active_endpoint: "http://127.0.0.1:20128/v1/responses",
  credential_id: "codex/local", context_limit: 16000, compact_threshold: 12000,
  include_thinking_in_history: false, reasoning_efforts: [] as string[],
}

test("renderer uses the same RAM model array for later bootstrap responses without models", () => {
  const cache = createModelCatalogCache<Model, BootstrapWire, Bootstrap, HostEvent>({ object, error })
  const token = "48b93106-1991-4803-aaeb-f54d46d54135"
  const wire = {
    conversations: [], accessOptions: [], selectedId: "a", activeModelId: "static-a",
    activeSends: [], pendingWorkspaceAccess: [], modelCatalogToken: token,
    modelCatalogRevision: 0, models: [baseModel()],
  }
  const first = cache.hydrate(wire)
  expect(cache.token()).toBe(token)
  const second = cache.hydrate({ ...wire, models: undefined })
  expect(second.models).toBe(first.models)
  expect(second.modelCatalogToken).toBe(first.modelCatalogToken)
  const changedToken = "c1adcc14-dd91-426a-91c7-43e1f91a6762"
  expect(() => cache.hydrate({ ...wire, modelCatalogToken: changedToken, models: undefined })).toThrow()
  const changed = cache.accept({ type: "model_catalog", models: [baseModel("Static B")],
    revision: 1, modelCatalogToken: changedToken })
  expect(changed).toEqual([baseModel("Static B")])
  expect(cache.hydrate({ ...wire, modelCatalogToken: changedToken, modelCatalogRevision: 1,
    models: undefined }).models).toBe(changed)
})

test("each Session receives its own model-list copy from RAM, not another provider invocation", async () => {
  let upstreamReads = 0
  const upstream: PluginHandle = { async invoke(name) {
    if (name === "list_models") upstreamReads++
    return { value: [baseModel()], error: null }
  } }
  let current = [baseModel()]
  const cached = createCachedModelHandle(upstream, () => current, "runtime.toml")
  const a = await cached.invoke("list_models", { runtime_config_path: "runtime.toml" })
  const b = await cached.invoke("list_models", { runtime_config_path: "runtime.toml" })
  expect(upstreamReads).toBe(0)
  expect(a.value).toEqual(b.value)
  expect(a.value).not.toBe(b.value)
  // No consumer can mutate another Session's model validation data.
  if (Array.isArray(a.value)) a.value[0].name = "Changed by Session"
  expect(b.value).toEqual([baseModel()])
  current = [baseModel("Static B")]
  expect((await cached.invoke("list_models", { runtime_config_path: "runtime.toml" })).value)
    .toEqual([baseModel("Static B")])
  await cached.invoke("list_models", { runtime_config_path: "another-runtime.toml" })
  expect(upstreamReads).toBe(1)
})

test("model catalog stays in app RAM, changes only on registration changes and explicit refresh", async () => {
  const temporary = await mkdtemp(join(root, ".verify-audit/model-cache-"))
  const workspace = join(temporary, "repo")
  await mkdir(workspace)
  const config = await readConfig({ root, workspace, databaseRoot: join(temporary, "db"),
    runtimePath: join(root, "configs/runtimev2.toml") })
  let source = [baseModel()], reads = 0
  const modelProvider: PluginHandle = { async invoke(name) {
    if (name === "list_models") { reads++; return { value: source, error: null } }
    if (name === "get_active_model") return { value: source[0], error: null }
    throw Error("Unexpected model operation " + name)
  } }
  const runtime: PluginHandle = { async invoke(name) { throw Error("Unexpected runtime operation " + name) } }
  const database = createConversationStore()
  const registry: PluginRegistry = { async resolve(capability) {
    return { value: capability === "database.events" ? database :
      capability === "session.model" ? modelProvider : runtime, error: null }
  } }
  const events: HostEvent[] = []
  let host: Awaited<ReturnType<typeof createDesktopHost>> | null = null
  try {
    host = await createDesktopHost(config, registry, event => events.push(event),
      undefined, undefined, undefined, grant)
    const bootstrap = await host.request({ method: "bootstrap" }) as Bootstrap
    expect(bootstrap.models).toEqual([baseModel()])
    expect(typeof bootstrap.modelCatalogToken).toBe("string")
    const firstToken = bootstrap.modelCatalogToken!
    const cachedBootstrap = await host.request({ method: "bootstrap",
      knownModelCatalogToken: firstToken }) as Record<string, unknown>
    expect(cachedBootstrap.modelCatalogToken).toBe(firstToken)
    expect(cachedBootstrap).not.toHaveProperty("models")
    expect(reads).toBe(1)
    const reserved = { method: "models_reserve" as const,
      namespaces: [{ extensionId: "codex-gateway", prefixes: ["codex/"] }],
      hostAuthorization: grant }
    await host.chatModelRequest(reserved)
    expect(reads).toBe(1)
    expect(events.filter(event => event.type === "model_catalog")).toHaveLength(0)
    expect((await host.request({ method: "bootstrap" }) as Bootstrap).models).toBe(bootstrap.models)

    const registration = { method: "models_register" as const, extensionId: "codex-gateway",
      models: [extensionModel], hostAuthorization: grant }
    await host.chatModelRequest(registration)
    expect(reads).toBe(1)
    const modelEvents = () => events.filter(event => event.type === "model_catalog")
    expect(modelEvents()).toHaveLength(1)
    expect(modelEvents()[0]).toMatchObject({ revision: 1 })
    const changedBootstrap = await host.request({ method: "bootstrap",
      knownModelCatalogToken: firstToken }) as Bootstrap
    expect(changedBootstrap.models).toHaveLength(2)
    const changedToken = changedBootstrap.modelCatalogToken!
    expect(changedToken).not.toBe(firstToken)
    expect(await host.request({ method: "bootstrap", knownModelCatalogToken: changedToken }))
      .not.toHaveProperty("models")
    const merged = (await host.request({ method: "bootstrap" }) as Bootstrap).models
    expect(merged.map(item => item.model_id)).toEqual(["static-a", "codex/test"])
    await host.chatModelRequest(registration) // A new registration with identical definitions is not a catalog change.
    expect(modelEvents()).toHaveLength(1)
    expect((await host.request({ method: "bootstrap" }) as Bootstrap).models).toBe(merged)

    await host.chatModelRequest({ method: "models_refresh", hostAuthorization: grant })
    expect(reads).toBe(2) // Explicit refresh is allowed to consult the source.
    expect(modelEvents()).toHaveLength(1)
    source = [baseModel("Static B")]
    await host.chatModelRequest({ method: "models_refresh", hostAuthorization: grant })
    expect(reads).toBe(3)
    expect(modelEvents()).toHaveLength(2)
    expect(modelEvents()[1]).toMatchObject({ revision: 2 })
    await host.chatModelRequest({ method: "models_unregister", extensionId: "codex-gateway",
      hostAuthorization: grant })
    expect(reads).toBe(3)
    expect(modelEvents()).toHaveLength(3)
    expect(modelEvents()[2]).toMatchObject({ revision: 3 })
    const afterRemoval = (await host.request({ method: "bootstrap" }) as Bootstrap).models
    expect(afterRemoval).toEqual([baseModel("Static B")])
    await host.chatModelRequest({ method: "models_unregister", extensionId: "codex-gateway",
      hostAuthorization: grant })
    expect(modelEvents()).toHaveLength(3)
    expect((await host.request({ method: "bootstrap" }) as Bootstrap).models).toBe(afterRemoval)
  } finally {
    await host?.close()
    await rm(temporary, { recursive: true, force: true })
  }
}, 15000)
