import { test, expect } from "bun:test"
import { readFileSync } from "node:fs"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { resolve, join } from "node:path"
import { tmpdir } from "node:os"
import { tokenProfile } from "../src/backend/config.js"
import { readConfig } from "../src/backend/config.js"
import { createExtensionModelRegistry } from "../src/backend/model_registration.public.js"

const root = resolve(import.meta.dir, "../../..")
const protocols = JSON.parse(readFileSync(resolve(root, "configs/model_protocol.json"), "utf8"))

test("Host reads protocol ID directly and rejects URL instead of guessing from it", () => {
  expect(tokenProfile(protocols, "mock_responses")).toEqual({ vendor: "openai", endpoint: "responses" })
  expect(tokenProfile(protocols, "deepseek_responses")).toEqual({ vendor: "deepseek", endpoint: "responses" })
  expect(() => tokenProfile(protocols, "https://api.openai.com/v1/responses")).toThrow()
})

test("extension owns RAM provider transport, while credential and endpoint remain per model", () => {
  const registry = createExtensionModelRegistry(protocolId => tokenProfile(protocols, protocolId).vendor)
  registry.reserve([{ extensionId: "fixture", prefixes: ["fixture/"] }])
  const models = ["first", "second", "third"].map(id => ({
    model_id: `fixture/${id}`, name: id, provider_id: "fixture", protocol_id: "mock_responses",
    transport_id: "http_sse" as const, credential_id: `fixture/${id}`,
    active_endpoint: "http://127.0.0.1:20132/v1/responses", context_limit: 100000,
    compact_threshold: 80000, include_thinking_in_history: false,
    reasoning_efforts: [] as string[], multimodal: [] as string[],
  }))
  expect(registry.register("fixture", models)).toEqual({ extensionId: "fixture", models: 3 })
  for (const model of models) {
    const owned = registry.get(model.model_id)!
    expect(owned.provider_id).toBe("fixture")
    expect(owned.protocol_id).toBe("mock_responses")
    expect(owned.transport_id).toBe("http_sse")
    expect(owned.credential_id).toBe(model.credential_id)
    expect(owned.active_endpoint).toBe(model.active_endpoint)
  }
  expect(() => registry.register("fixture", [{ ...models[0]!, protocol_id: "not_declared" }])).toThrow()
  expect(() => registry.register("fixture", [{ ...models[0]!, provider_id: "openai" }])).toThrow()
  expect(() => registry.register("fixture", [{ ...models[0]!, transport_id: "websocket" as "http_sse" }])).toThrow()
  expect(registry.entries()).toHaveLength(3)
})

test("auto-installed settings upgrade preserves user credentials, URLs and active model", async () => {
  if (process.platform !== "win32") return
  const directory = await mkdtemp(join(tmpdir(), "hh-provider-migrate-"))
  const old = process.env.HH_EXECUTABLE_DIR
  try {
    const configDir = join(directory, "configs")
    await mkdir(configDir, { recursive: true })
    const base = await readFile(join(root, "configs/settings.toml"), "utf8")
    const previous = base.replace(/^provider_id = .*\r?\n|^protocol_id = .*\r?\n/gm, "")
      .replace('credential_id = "openai/default"', 'credential_id = "user/custom-secret"')
    await writeFile(join(configDir, "settings.toml"), previous)
    await writeFile(join(configDir, "runtimev2.toml"),
      await readFile(join(root, "configs/runtimev2.toml"), "utf8"))
    process.env.HH_EXECUTABLE_DIR = join(directory, "bin")
    await readConfig({ root })
    const migrated = await readFile(join(configDir, "settings.toml"), "utf8")
    expect(migrated).toContain('credential_id = "user/custom-secret"')
    expect(migrated).toContain('active_model = "gpt-5.6-sol"')
    expect(migrated).toContain('provider_id = "openai"')
    expect(migrated).toContain('protocol_id = "openai_responses"')
    expect(await readFile(join(configDir, "settings.toml.before-provider-routing.bak"), "utf8"))
      .toBe(previous)
    expect(await readFile(join(configDir, "providers.toml"), "utf8"))
      .toBe(await readFile(join(root, "configs/providers.toml"), "utf8"))
    await readConfig({ root })
    expect(await readFile(join(configDir, "settings.toml"), "utf8")).toBe(migrated)
    const custom = migrated + '\n[[model]]\nmodel_id = "custom-local-model"\n'
    await writeFile(join(configDir, "settings.toml"), custom)
    expect(readConfig({ root })).rejects.toThrow("Installed model needs explicit provider_id and protocol_id")
    expect(await readFile(join(configDir, "settings.toml"), "utf8")).toBe(custom)
  } finally {
    if (old === undefined) delete process.env.HH_EXECUTABLE_DIR
    else process.env.HH_EXECUTABLE_DIR = old
    await rm(directory, { recursive: true, force: true })
  }
})
