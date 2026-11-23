import { expect, test } from "bun:test"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import { createConversationStore } from "../../lib/conversation-store/dist/index.js"
import * as activeModel from "../../package/chat-workspace/src/backend/legacy_model.public.js"
import { createDesktopHost } from "./legacy_host_fixture.js"
import { readConfig } from "../src/backend/config.js"
import { error, object, isRequest, type Bootstrap, type HostEvent, type Model } from "@hh/desktop-protocol"
import { normalize_error } from "@hh/error-contract"
import type { PluginHandle, PluginRegistry } from "../../package/chat-workspace/internal/session/dist/session.public.js"

const modelPorts = { error, object, normalizeError: normalize_error }
const readActiveModel = (directory: string) => activeModel.readActiveModel(directory, modelPorts)
const writeActiveModel = (directory: string, selection: { model_id: string; reasoning_effort?: string }) =>
  activeModel.writeActiveModel(directory, selection, modelPorts)
const validateActiveModel = (selection: { model_id: string; reasoning_effort?: string }, models: readonly Model[]) =>
  activeModel.validateActiveModel(selection, models, modelPorts)

const root = resolve(import.meta.dir, "../..")
const models: Model[] = [
  { model_id: "model-a", name: "Model A", provider: "a", context_limit: 8000,
    reasoning_efforts: ["low", "high"], reasoning_effort: "low" },
  { model_id: "model-b", name: "Model B", provider: "b", context_limit: 16000, reasoning_efforts: [] },
]
const defaultSelection = { model_id: "model-a", reasoning_effort: "low" }
const grant = "reasoning-test-authorization"
const extension = {
  model_id: "codex/test", name: "Extension model",
  active_endpoint: "http://127.0.0.1:20128/v1/responses", credential_id: "codex/local",
  context_limit: 16000, compact_threshold: 12000, include_thinking_in_history: false,
  reasoning_efforts: ["low", "high"],
}
const ok = (value: unknown) => ({ value, error: null })
const boundaryFailure = { source: "fixture", operation: "map_static_config", type: "test_boundary",
  message: "Stop before invoking any provider", data: [], causes: [] }

async function fixture() {
  await mkdir(join(root, ".verify-audit"), { recursive: true })
  const temporary = await mkdtemp(join(root, ".verify-audit", "desktop-model-"))
  const workspace = join(temporary, "repo")
  await mkdir(workspace)
  const config = await readConfig({ root, workspace, databaseRoot: join(temporary, "db"),
    runtimePath: join(root, "configs/runtimev2.toml") })
  const database: PluginHandle = createConversationStore()
  const provider: PluginHandle = { async invoke(name) {
    if (name === "list_models") return ok(models)
    if (name === "get_active_model") return ok(models[0])
    throw Error("Unexpected model capability")
  } }
  let beforeModel: (() => Promise<void>) | undefined
  let modelCalls = 0
  const session: PluginHandle = { async invoke(name) {
    if (name !== "map_static_config") throw Error("Unexpected Session operation: " + name)
    modelCalls++
    await beforeModel?.()
    return { value: null, error: boundaryFailure }
  } }
  const registry: PluginRegistry = { async resolve(capability) {
    return ok(capability === "database.events" ? database : capability === "session.runtime" ? session : provider)
  } }
  const events: HostEvent[] = []
  let host = await createDesktopHost(config, registry, event => events.push(event),
    undefined, undefined, undefined, grant)
  const owner = (await host.request({ method: "bootstrap" }) as Bootstrap).selectedId
  const directory = (id = owner) => join(config.databaseRoot, basename(workspace), id)
  let sequence = 0
  return {
    config, owner, workspace, directory, events,
    path: (id = owner) => join(directory(id), "model_active.json"),
    get host() { return host },
    get modelCalls() { return modelCalls },
    beforeModel(check: () => Promise<void>) { beforeModel = check },
    open: (id = owner) => host.request({ method: "open", conversationId: id, viewId: `v-${++sequence}` }),
    async send(model_id: string, reasoning_effort?: string) {
      const id = `send-${++sequence}`
      expect(await host.request({ method: "send", input: { type: "send", id, conversationId: owner,
        text: "test", items: { model_id, ...(reasoning_effort === undefined ? {} : { reasoning_effort }), access: "none" },
      } })).toMatchObject({ accepted: true })
      for (let i = 0; i < 500; i++) {
        if (events.some(event => event.type === "activity" && event.activity.sendId === id
          && event.activity.status === "failed")) return
        await Bun.sleep(10)
      }
      throw Error("Send did not reach its fixture boundary")
    },
    async register() {
      await host.chatModelRequest({ method: "models_reserve", namespaces: [{ extensionId: "codex-gateway", prefixes: ["codex/"] }],
        hostAuthorization: grant })
      await host.chatModelRequest({ method: "models_register", extensionId: "codex-gateway", models: [extension], hostAuthorization: grant })
    },
    async restart() {
      await host.close()
      host = await createDesktopHost(config, registry, event => events.push(event),
        undefined, undefined, undefined, grant)
    },
    async close() { await host.close(); await rm(temporary, { recursive: true, force: true }) },
  }
}

test("opening reads disk each time; missing files and unavailable models fall back without writing", async () => {
  const f = await fixture()
  try {
    await mkdir(join(f.config.databaseRoot, "tmp"), { recursive: true })
    // A stale tmp choice must never become the initial model.
    await writeFile(join(f.config.databaseRoot, "tmp", "chat-workspace-ui.json"), JSON.stringify({
      collapsedRepositories: [], recentModel: { model_id: "model-b" }, recentModelConversationId: f.owner,
    }))
    await f.restart()
    expect(await f.open()).toEqual(defaultSelection)
    expect(await readActiveModel(f.directory())).toBeNull()
    await writeActiveModel(f.directory(), { model_id: "model-a", reasoning_effort: "high" })
    expect(await f.open()).toEqual({ model_id: "model-a", reasoning_effort: "high" })
    // No cached per-conversation selection may hide changes to its durable file.
    await writeActiveModel(f.directory(), { model_id: "model-b" })
    expect(await f.open()).toEqual({ model_id: "model-b" })
    await writeActiveModel(f.directory(), { model_id: "removed-model", reasoning_effort: "high" })
    const saved = await readFile(f.path(), "utf8")
    expect(await f.open()).toEqual(defaultSelection)
    expect(await readFile(f.path(), "utf8")).toBe(saved)
    await f.restart()
    expect(await f.open()).toEqual(defaultSelection)
    expect(await readFile(f.path(), "utf8")).toBe(saved)
    const second = await f.host.request({ method: "create", repositoryPath: f.workspace }) as { id: string }
    expect(await f.open(second.id)).toEqual(defaultSelection)
    expect(await readActiveModel(f.directory(second.id))).toBeNull()
    await writeActiveModel(f.directory(), { model_id: "model-a", reasoning_effort: "unsupported" })
    await expect(f.open()).rejects.toMatchObject({ operation: "model_active" })
    await writeFile(f.path(), "{broken-json")
    await expect(f.open()).rejects.toMatchObject({ operation: "model_active", causes: [expect.anything()] })
    expect(await readFile(f.path(), "utf8")).toBe("{broken-json")
  } finally { await f.close() }
}, 15000)

test("Send alone saves static/extension model and effort before model mapping; failed writes prevent model calls", async () => {
  const f = await fixture()
  try {
    expect(await f.open()).toEqual(defaultSelection)
    expect(await readActiveModel(f.directory())).toBeNull()
    f.beforeModel(async () => {
      expect(await readActiveModel(f.directory())).toEqual({ model_id: "model-a", reasoning_effort: "high" })
    })
    await f.send("model-a", "high")
    expect(f.modelCalls).toBe(1)
    await f.restart()
    expect(await f.open()).toEqual({ model_id: "model-a", reasoning_effort: "high" })
    f.beforeModel(async () => { expect(await readActiveModel(f.directory())).toEqual({ model_id: "model-b" }) })
    await f.send("model-b")
    expect(f.modelCalls).toBe(2)
    await f.register()
    const saved = { model_id: "codex/test", reasoning_effort: "high" }
    f.beforeModel(async () => { expect(await readActiveModel(f.directory())).toEqual(saved) })
    await f.send("codex/test", "high")
    expect(f.modelCalls).toBe(3)
    const tmp = JSON.parse(await readFile(join(f.config.databaseRoot, "tmp", "chat-workspace-ui.json"), "utf8"))
    expect(tmp).not.toHaveProperty("recentModel")
    expect(tmp).not.toHaveProperty("recentModelConversationId")
    await rm(join(f.config.databaseRoot, "tmp"), { recursive: true })
    await f.restart()
    expect(await f.open()).toEqual(defaultSelection)
    expect(await readActiveModel(f.directory())).toEqual(saved)
    await f.register()
    expect(await f.open()).toEqual(saved)
    await f.host.chatModelRequest({ method: "models_unregister", extensionId: "codex-gateway", hostAuthorization: grant })
    expect(await f.open()).toEqual(defaultSelection)
    expect(await readActiveModel(f.directory())).toEqual(saved)
    // Sending the UI fallback is the explicit point where it becomes durable.
    f.beforeModel(async () => { expect(await readActiveModel(f.directory())).toEqual(defaultSelection) })
    await f.send("model-a", "low")
    expect(f.modelCalls).toBe(4)
    // Invalid selections cannot overwrite a valid saved choice.
    await f.send("model-b", "high")
    expect(f.modelCalls).toBe(4)
    expect(f.events.some(event => event.type === "error" && event.error.operation === "model_active")).toBe(true)
    expect(await readActiveModel(f.directory())).toEqual(defaultSelection)
    await rm(f.path())
    await mkdir(f.path()) // Force atomic file replacement to fail.
    await f.send("model-a", "high")
    expect(f.modelCalls).toBe(4)
    expect(f.events.some(event => event.type === "error" && event.error.type !== "test_boundary")).toBe(true)
  } finally { await f.close() }
}, 25000)

test("active model reader preserves valid data and original corruption errors; catalog validation belongs to Host", async () => {
  await mkdir(join(root, ".verify-audit"), { recursive: true })
  const temporary = await mkdtemp(join(root, ".verify-audit", "desktop-model-read-"))
  try {
    expect(await readActiveModel(temporary)).toBeNull()
    const path = join(temporary, "model_active.json")
    await writeFile(path, "{broken-json")
    await expect(readActiveModel(temporary)).rejects.toMatchObject({ operation: "model_active", causes: [expect.anything()] })
    await writeFile(path, JSON.stringify({ model_id: "unavailable" }))
    expect(await readActiveModel(temporary)).toEqual({ model_id: "unavailable" })
    expect(() => validateActiveModel({ model_id: "unavailable" }, models)).toThrow()
    expect(() => validateActiveModel({ model_id: "model-a" }, models)).toThrow()
    await writeActiveModel(temporary, { model_id: "model-a", reasoning_effort: "high" })
    expect(await readActiveModel(temporary)).toEqual({ model_id: "model-a", reasoning_effort: "high" })
  } finally { await rm(temporary, { recursive: true, force: true }) }
})

test("Desktop no longer accepts a separate model persistence request", () => {
  expect(isRequest({ method: "set_model", conversationId: "conversation-1", selection: defaultSelection })).toBe(false)
})


test("switching A -> B -> A in one running app re-reads edited/deleted model files, never a RAM selection", async () => {
  const f = await fixture()
  try {
    const second = await f.host.request({ method: "create", repositoryPath: f.workspace }) as { id: string }
    await writeFile(f.path(), JSON.stringify({ model_id: "model-a", reasoning_effort: "high" }))
    await writeFile(f.path(second.id), JSON.stringify({ model_id: "model-b" }))
    expect(await f.open()).toEqual({ model_id: "model-a", reasoning_effort: "high" })
    expect(await f.open(second.id)).toEqual({ model_id: "model-b" })
    // No host restart: an external file change must win on the next click.
    await writeFile(f.path(), JSON.stringify({ model_id: "model-a", reasoning_effort: "low" }))
    expect(await f.open()).toEqual(defaultSelection)
    expect(await f.open(second.id)).toEqual({ model_id: "model-b" })
    await writeFile(f.path(), JSON.stringify({ model_id: "model-b" }))
    expect(await f.open()).toEqual({ model_id: "model-b" })
    expect(await f.open(second.id)).toEqual({ model_id: "model-b" })
    const unavailable = JSON.stringify({ model_id: "uninstalled/model", reasoning_effort: "high" })
    await writeFile(f.path(), unavailable)
    expect(await f.open()).toEqual(defaultSelection)
    expect(await readFile(f.path(), "utf8")).toBe(unavailable)
    await rm(f.path())
    await f.open(second.id)
    expect(await f.open()).toEqual(defaultSelection)
    expect(await readActiveModel(f.directory())).toBeNull()
  } finally { await f.close() }
}, 15000)
