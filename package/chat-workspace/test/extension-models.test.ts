import { test, expect } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createExtensionModelRegistry } from "../src/backend/model_registration.public.js"
import { isRequest } from "../../desktop_protocol/src/protocol.public.js"
import { createExtensionCatalog } from "../../../host/desktop/src/extension_catalog.owner.js"
import { extensionModels as codexGatewayModels } from "../../../plugins/codex_gateway/src/backend/models.mts"
import { mapStaticConfig } from "../../../lib/session-runtime-v2/src/static_config.public.js"

const root = resolve(import.meta.dir, "../../..")
const settings = join(root, "configs/settings.toml")
const grant = "a".repeat(72)
const namespaces = [{ extensionId: "fixture", prefixes: ["fixture/"] }]
const model = {
  model_id: "fixture/native-mcp",
  name: "Fixture extension model",
  active_endpoint: "http://127.0.0.1:20132/v1/responses",
  credential_id: "fixture/local",
  provider_id: "fixture", protocol_id: "mock_responses", transport_id: "http_sse",
  context_limit: 500000, compact_threshold: 400000,
  include_thinking_in_history: false, reasoning_efforts: [] as string[], multimodal: [] as string[],
}
const registry = () => createExtensionModelRegistry(protocol => {
  if (protocol !== "mock_responses") throw Error("Unsupported protocol")
  return "openai"
})

test("extension owns in-RAM models, with no settings writes, namespace conflicts or unowned model IDs", async () => {
  const before = await readFile(settings)
  const store = registry()
  store.reserve(namespaces)
  expect(store.owns(model.model_id)).toBe(true)
  expect(store.get(model.model_id)).toBeUndefined()
  expect(store.register("fixture", [model])).toEqual({ extensionId: "fixture", models: 1 })
  expect(store.get(model.model_id)?.active_endpoint).toBe(model.active_endpoint)
  expect(store.entries()[0]?.extensionId).toBe("fixture")
  expect(() => store.register("fixture", [model, { ...model, model_id: "other/model" }])).toThrow()
  expect(store.get(model.model_id)?.name).toBe(model.name) // atomic failure retains previous snapshot
  expect(() => store.register("github", [model])).toThrow()
  expect(() => store.reserve([...namespaces, { extensionId: "other", prefixes: ["fixture/"] }])).toThrow()
  expect(store.unregister("fixture")).toBe(true)
  expect(store.owns(model.model_id)).toBe(true)
  expect(store.get(model.model_id)).toBeUndefined()
  expect(await readFile(settings)).toEqual(before)
})

test("untrusted malformed model definitions are rejected without overwriting the active snapshot", () => {
  const store = registry()
  store.reserve(namespaces)
  store.register("fixture", [model])
  const malformed: unknown[] = [
    null, 0, "invalid", [],
    { ...model, context_limit: "500000" },
    { ...model, context_limit: -1 },
    { ...model, compact_threshold: "400000" },
    { ...model, compact_threshold: model.context_limit },
    { ...model, reasoning_efforts: ["low", 123] },
    { ...model, multimodal: ["image", "text"] },
    { ...model, transcript: "false" },
  ]
  for (const candidate of malformed) {
    expect(() => store.register("fixture", [candidate as typeof model]))
      .toThrow("Invalid owned model definition")
    expect(store.get(model.model_id)).toEqual(model)
  }
})

test("Host-authenticated late extension registration atomically claims a fresh namespace without resetting installed models", () => {
  const store = registry()
  store.reserve(namespaces)
  store.register("fixture", [model])
  const additional = { ...model, model_id: "additional/one", name: "Additional model",
    provider_id: "additional", credential_id: "additional/local" }
  expect(() => store.register("additional", [additional])).toThrow("no authorized model namespace")
  expect(() => store.register("additional", [{ ...additional, context_limit: 0 }], ["additional/"]))
    .toThrow("Invalid owned model definition")
  expect(store.owns("additional/one")).toBe(false)
  expect(store.register("additional", [additional], ["additional/"]))
    .toEqual({ extensionId: "additional", models: 1 })
  expect(store.get(additional.model_id)).toMatchObject(additional)
  expect(store.get(model.model_id)).toMatchObject(model)
  expect(() => store.register("other", [{ ...additional, model_id: "additional/other" }], ["additional/"]))
    .toThrow("Conflicting or invalid model namespace ownership")
  expect(() => store.register("additional", [additional], ["other/"]))
    .toThrow("cannot change an authorized model namespace")
  expect(store.entries()).toHaveLength(2)
  expect(store.unregister("additional")).toBe(true)
  expect(store.get(model.model_id)).toMatchObject(model)
})

test("Host-authenticated cross-process request cannot be spoofed without its capability", () => {
  expect(isRequest({ method: "models_reserve", namespaces })).toBe(false)
  expect(isRequest({ method: "models_reserve", namespaces, hostAuthorization: grant })).toBe(true)
  expect(isRequest({ method: "models_register", extensionId: "fixture", models: [model] })).toBe(false)
  expect(isRequest({ method: "models_register", extensionId: "fixture", models: [model],
    hostAuthorization: grant })).toBe(true)
  expect(isRequest({ method: "models_register", extensionId: "additional", models: [model],
    prefixes: ["additional/"], hostAuthorization: grant })).toBe(true)
  expect(isRequest({ method: "models_register", extensionId: "additional", models: [model],
    prefixes: ["additional/"], hostAuthorization: "invalid" })).toBe(false)
  expect(isRequest({ method: "models_register", extensionId: "additional", models: [model],
    prefixes: ["../"], hostAuthorization: grant })).toBe(false)
  expect(isRequest({ method: "models_refresh" })).toBe(false)
  expect(isRequest({ method: "models_refresh", hostAuthorization: grant })).toBe(true)
})

test("extension.toml declares reusable API permissions and namespaces, not individual models", async () => {
  const profile = await mkdtemp(join(tmpdir(), "hh-model-catalog-"))
  try {
    const catalog = await createExtensionCatalog(join(root, "configs/extension.toml"), profile)
    const spec = (await catalog.list()).find(item => item.id === "codex-gateway")
    expect(spec?.view).toBe("right.panel")
    expect(spec?.script).toBe("embedded.js")
    expect(spec?.style).toBe("embedded.css")
    expect(spec?.capability).toBe("models.register")
    expect(spec?.modelPrefixes).toEqual(["codex/"])
    expect(spec?.requestedApis).toEqual([
      "chat_workspace.models.register", "chat_workspace.models.refresh"])
    expect("model" in (spec ?? {})).toBe(false)
    await catalog.install("codex-gateway")
    expect((await catalog.requireInstalled("codex-gateway")).id).toBe("codex-gateway")
  } finally { await rm(profile, { recursive: true, force: true }) }
})

test("Codex extension owns all eight model definitions, maps into TS SessionConfig, and never modifies settings", async () => {
  const previous = await readFile(settings)
  const offered = codexGatewayModels()
  expect(offered).toHaveLength(8)
  const store = createExtensionModelRegistry(protocol => {
    if (protocol !== "mock_responses") throw Error("Unexpected protocol")
    return "openai"
  })
  store.reserve([{ extensionId: "codex-gateway", prefixes: ["codex/"] }])
  expect(store.register("codex-gateway", offered)).toEqual({
    extensionId: "codex-gateway", models: 8,
  })
  for (const offeredModel of offered) {
    const override = { ...store.get(offeredModel.model_id), compaction_prompt_path: join(root, "COMPACTION.md") }
    const mapped = await mapStaticConfig({ workspace_path: root,
      runtime_config_path: join(root, "configs/runtimev2.toml"),
      model_id: offeredModel.model_id, model_override: override })
    expect(mapped.error).toBeNull()
    expect(mapped.value?.model).toMatchObject({
      id: offeredModel.model_id, url: "http://127.0.0.1:20128/v1/responses",
      credential_signature: "codex-gateway/local", transcript: false,
    })
  }
  expect(await readFile(settings)).toEqual(previous)
  const text = previous.toString("utf8")
  expect(text).not.toContain('model_id = "codex/')
  expect(text).toContain('active_model = "gpt-5.6-sol"')
  expect(store.unregister("codex-gateway")).toBe(true)
  expect(store.entries()).toHaveLength(0)
})
