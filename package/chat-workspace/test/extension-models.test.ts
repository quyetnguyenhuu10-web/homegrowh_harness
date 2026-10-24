import { test, expect } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createExtensionModelRegistry } from "../src/backend/model_registration.public.js"
import { isRequest } from "../../desktop_protocol/src/protocol.public.js"
import { createExtensionCatalog } from "../../../host/desktop/src/extension_catalog.owner.js"
import { plugin as chatgptWeb } from "../../../plugins/chatgpt-web/src/index.mjs"
import { plugin as codexGateway } from "../../../plugins/codex_gateway/src/index.mjs"
import { mapStaticConfig, buildSessionConfig } from "../../../lib/session-runtime-v2/src/static_config.public.js"

const root = resolve(import.meta.dir, "../../..")
const settings = join(root, "configs/settings.toml")
const grant = "a".repeat(72)
const namespaces = [{ extensionId: "chatgpt-web", prefixes: ["chatgpt-web/", "chatgpt-web-cos/"] }]
const model = {
  model_id: "chatgpt-web-cos/native-mcp",
  name: "ChatGPT extension model",
  active_endpoint: "http://127.0.0.1:20132/v1/responses",
  credential_id: "chatgpt-web/local",
  context_limit: 500000, compact_threshold: 400000,
  include_thinking_in_history: false, reasoning_efforts: [] as string[], multimodal: [] as string[],
}
const registry = () => createExtensionModelRegistry(url => {
  if (!url.startsWith("http://127.0.0.1:")) throw Error("Unsupported endpoint")
  return "openai"
})

test("extension owns in-RAM models, with no settings writes, namespace conflicts or unowned model IDs", async () => {
  const before = await readFile(settings)
  const store = registry()
  store.reserve(namespaces)
  expect(store.owns(model.model_id)).toBe(true)
  expect(store.get(model.model_id)).toBeUndefined()
  expect(store.register("chatgpt-web", [model])).toEqual({ extensionId: "chatgpt-web", models: 1 })
  expect(store.get(model.model_id)?.active_endpoint).toBe(model.active_endpoint)
  expect(store.entries()[0]?.extensionId).toBe("chatgpt-web")
  expect(() => store.register("chatgpt-web", [model, { ...model, model_id: "other/model" }])).toThrow()
  expect(store.get(model.model_id)?.name).toBe(model.name) // atomic failure retains previous snapshot
  expect(() => store.register("github", [model])).toThrow()
  expect(() => store.reserve([...namespaces, { extensionId: "other", prefixes: ["chatgpt-web/"] }])).toThrow()
  expect(store.unregister("chatgpt-web")).toBe(true)
  expect(store.owns(model.model_id)).toBe(true)
  expect(store.get(model.model_id)).toBeUndefined()
  expect(await readFile(settings)).toEqual(before)
})

test("untrusted malformed model definitions are rejected without overwriting the active snapshot", () => {
  const store = registry()
  store.reserve(namespaces)
  store.register("chatgpt-web", [model])
  const malformed: unknown[] = [
    null, 0, "invalid", [],
    { ...model, context_limit: "500000" },
    { ...model, context_limit: -1 },
    { ...model, compact_threshold: "400000" },
    { ...model, compact_threshold: model.context_limit },
    { ...model, reasoning_efforts: ["low", 123] },
    { ...model, multimodal: ["image", "text"] },
  ]
  for (const candidate of malformed) {
    expect(() => store.register("chatgpt-web", [candidate as typeof model]))
      .toThrow("Invalid owned model definition")
    expect(store.get(model.model_id)).toEqual(model)
  }
})

test("Host-authenticated late extension registration atomically claims a fresh namespace without resetting installed models", () => {
  const store = registry()
  store.reserve(namespaces)
  store.register("chatgpt-web", [model])
  const microtalk = { ...model, model_id: "microtalk/vi-1m", name: "MicroTalk 1M" }
  expect(() => store.register("microtalk", [microtalk])).toThrow("no authorized model namespace")
  expect(() => store.register("microtalk", [{ ...microtalk, context_limit: 0 }], ["microtalk/"]))
    .toThrow("Invalid owned model definition")
  expect(store.owns("microtalk/vi-1m")).toBe(false)
  expect(store.register("microtalk", [microtalk], ["microtalk/"]))
    .toEqual({ extensionId: "microtalk", models: 1 })
  expect(store.get(microtalk.model_id)).toMatchObject(microtalk)
  expect(store.get(model.model_id)).toMatchObject(model)
  expect(() => store.register("other", [{ ...microtalk, model_id: "microtalk/other" }], ["microtalk/"]))
    .toThrow("Conflicting or invalid model namespace ownership")
  expect(() => store.register("microtalk", [microtalk], ["other/"]))
    .toThrow("cannot change an authorized model namespace")
  expect(store.entries()).toHaveLength(2)
  expect(store.unregister("microtalk")).toBe(true)
  expect(store.get(model.model_id)).toMatchObject(model)
})

test("Host-authenticated cross-process request cannot be spoofed without its capability", () => {
  expect(isRequest({ method: "models_reserve", namespaces })).toBe(false)
  expect(isRequest({ method: "models_reserve", namespaces, hostAuthorization: grant })).toBe(true)
  expect(isRequest({ method: "models_register", extensionId: "chatgpt-web", models: [model] })).toBe(false)
  expect(isRequest({ method: "models_register", extensionId: "chatgpt-web", models: [model],
    hostAuthorization: grant })).toBe(true)
  expect(isRequest({ method: "models_register", extensionId: "microtalk", models: [model],
    prefixes: ["microtalk/"], hostAuthorization: grant })).toBe(true)
  expect(isRequest({ method: "models_register", extensionId: "microtalk", models: [model],
    prefixes: ["microtalk/"], hostAuthorization: "invalid" })).toBe(false)
  expect(isRequest({ method: "models_register", extensionId: "microtalk", models: [model],
    prefixes: ["../"], hostAuthorization: grant })).toBe(false)
  expect(isRequest({ method: "models_refresh" })).toBe(false)
  expect(isRequest({ method: "models_refresh", hostAuthorization: grant })).toBe(true)
})

test("extension.toml declares reusable API permissions and namespaces, not individual models", async () => {
  const profile = await mkdtemp(join(tmpdir(), "hh-model-catalog-"))
  try {
    const catalog = await createExtensionCatalog(join(root, "configs/extension.toml"), profile)
    const spec = (await catalog.list()).find(item => item.id === "chatgpt-web")
    expect(spec?.view).toBe("right.panel")
    expect(spec?.script).toBe("embedded.js")
    expect(spec?.style).toBe("embedded.css")
    expect(spec?.capability).toBe("models.register")
    expect(spec?.modelPrefixes).toEqual(["chatgpt-web-cos/", "chatgpt-web/"])
    expect(spec?.requestedApis).toEqual([
      "chat_workspace.models.register", "chat_workspace.models.refresh"])
    expect("model" in (spec ?? {})).toBe(false)
    await catalog.install("chatgpt-web")
    expect((await catalog.requireInstalled("chatgpt-web")).id).toBe("chatgpt-web")
  } finally { await rm(profile, { recursive: true, force: true }) }
})

test("ChatGPT Web itself provides the RAM model catalog and TS maps it into native SessionConfig", async () => {
  const before = await readFile(settings)
  const offered = await chatgptWeb.invoke({ api: 13 })
  expect(offered.error).toBeNull()
  expect(offered.value.map((entry: typeof model) => entry.model_id)).toEqual([
    "chatgpt-web-cos/native-mcp", "chatgpt-web-cos/default", "chatgpt-web/gpt-5.6-sol"])
  const owned = registry()
  owned.reserve(namespaces)
  owned.register("chatgpt-web", offered.value)
  const selected = owned.get(model.model_id)!
  const override = { ...selected, compaction_prompt_path: join(root, "COMPACTION.md") }
  const common = { runtime_config_path: join(root, "configs/runtimev2.toml"), workspace_path: root,
    model_id: selected.model_id, model_override: override }
  const mapped = await mapStaticConfig(common)
  expect(mapped.error).toBeNull()
  expect(mapped.value?.model).toMatchObject({
    id: selected.model_id, url: selected.active_endpoint, credential_signature: selected.credential_id,
  })
  const built = await buildSessionConfig({ ...common, history: [], session_current: { messages: [] } })
  expect(built.error).toBeNull()
  expect(built.value?.model.id).toBe(selected.model_id)
  expect(await readFile(settings)).toEqual(before)
})

test("Codex extension owns all seven model definitions, maps into TS SessionConfig, and never modifies settings", async () => {
  const previous = await readFile(settings)
  const offered = await codexGateway.invoke({ api: 13, input: {} })
  expect(offered.error).toBeNull()
  expect(offered.value).toHaveLength(7)
  const store = createExtensionModelRegistry(url => {
    if (url !== "http://127.0.0.1:20128/v1/responses") throw Error("Unexpected route")
    return "openai"
  })
  store.reserve([{ extensionId: "codex-gateway", prefixes: ["codex/"] }])
  expect(store.register("codex-gateway", offered.value)).toEqual({
    extensionId: "codex-gateway", models: 7,
  })
  for (const model of offered.value) {
    const override = { ...store.get(model.model_id), compaction_prompt_path: join(root, "COMPACTION.md") }
    const mapped = await mapStaticConfig({ workspace_path: root,
      runtime_config_path: join(root, "configs/runtimev2.toml"),
      model_id: model.model_id, model_override: override })
    expect(mapped.error).toBeNull()
    expect(mapped.value?.model).toMatchObject({
      id: model.model_id, url: "http://127.0.0.1:20128/v1/responses",
      credential_signature: "codex-gateway/local",
    })
  }
  expect(await readFile(settings)).toEqual(previous)
  const text = previous.toString("utf8")
  expect(text).not.toContain('model_id = "codex/')
  expect(text).toContain('active_model = "gpt-5.6-sol"')
  expect(store.unregister("codex-gateway")).toBe(true)
  expect(store.entries()).toHaveLength(0)
})
