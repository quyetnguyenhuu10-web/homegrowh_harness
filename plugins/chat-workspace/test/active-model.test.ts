import { expect, test } from "bun:test"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import { createConversationStore } from "../../../lib/conversation-store/dist/index.js"
import { readActiveModel, validateActiveModel, writeActiveModel } from "../../../package/chat-workspace/src/backend/active_model.js"
import { createDesktopHost } from "../../../package/chat-workspace/src/backend/host.public.js"
import { readConfig } from "../../../package/chat-workspace/src/backend/config.js"
import type { PluginHandle, PluginRegistry } from "../../../package/chat-workspace/internal/session/dist/session.public.js"
import type { ActiveModelSelection, Bootstrap, Model } from "../src/protocol.js"

const root = resolve(import.meta.dir, "../../..")
const models: Model[] = [
  { model_id: "model-a", name: "Model A", provider: "a", context_limit: 8000,
    reasoning_efforts: ["low", "high"], reasoning_effort: "low" },
  { model_id: "model-b", name: "Model B", provider: "b", context_limit: 16000, reasoning_efforts: [] },
]

test("Host saves the selected model and reasoning before Send and restores them on reopen and restart", async () => {
  const audit = join(root, ".verify-audit")
  await mkdir(audit, { recursive: true })
  const temporary = await mkdtemp(join(audit, "desktop-model-"))
  const workspace = join(temporary, "repo")
  await mkdir(workspace)
  const config = await readConfig({ root, workspace, databaseRoot: join(temporary, "db") })
  const database: PluginHandle = createConversationStore()
  const modelPlugin: PluginHandle = { async invoke(name) {
    if (name === "list_models") return { value: models, error: null }
    if (name === "get_active_model") return { value: models[0], error: null }
    throw Error("Unexpected model capability")
  } }
  const registry: PluginRegistry = { async resolve(capability) {
    return { value: capability === "database.events" ? database : modelPlugin, error: null }
  } }
  let host: Awaited<ReturnType<typeof createDesktopHost>> | undefined
  try {
    host = await createDesktopHost(config, registry, () => {}, undefined, undefined)
    const selectedId = (await host.request({ method: "bootstrap" }) as Bootstrap).selectedId
    const directory = join(config.databaseRoot, basename(workspace), selectedId)
    const open = async (viewId: string) => host!.request({ method: "open", conversationId: selectedId, viewId })
    expect(await open("view-1")).toEqual({ model_id: "model-a", reasoning_effort: "low" })
    expect(JSON.parse(await readFile(join(directory, "model_active.json"), "utf8")))
      .toEqual({ model_id: "model-a", reasoning_effort: "low" })
    // Changing the choice, without sending any message, must persist.
    await host.request({ method: "set_model", conversationId: selectedId, selection: { model_id: "model-b" } })
    expect(await open("view-2")).toEqual({ model_id: "model-b" })
    const selections: ActiveModelSelection[] = [
      { model_id: "model-a", reasoning_effort: "low" },
      { model_id: "model-a", reasoning_effort: "high" },
      { model_id: "model-b" },
      { model_id: "model-a", reasoning_effort: "high" },
    ]
    await Promise.all(selections.map(selection => host!.request({
      method: "set_model", conversationId: selectedId, selection,
    })))
    expect(await open("view-3")).toEqual(selections.at(-1))
    expect(JSON.parse(await readFile(join(directory, "model_active.json"), "utf8"))).toEqual(selections.at(-1))
    await host.close()
    host = undefined
    host = await createDesktopHost(config, registry, () => {}, undefined, undefined)
    expect((await host.request({ method: "bootstrap" }) as Bootstrap).selectedId).toBe(selectedId)
    expect(await open("view-after-restart")).toEqual({ model_id: "model-a", reasoning_effort: "high" })
    const created = await host.request({ method: "create", repositoryPath: workspace }) as { id: string }
    expect(created.id).not.toBe(selectedId)
    expect(await host.request({ method: "open", conversationId: created.id, viewId: "second" }))
      .toEqual({ model_id: "model-a", reasoning_effort: "low" })
    await host.request({ method: "set_model", conversationId: created.id, selection: { model_id: "model-b" } })
    expect(await host.request({ method: "open", conversationId: created.id, viewId: "second-again" }))
      .toEqual({ model_id: "model-b" })
    expect(await open("first-again")).toEqual({ model_id: "model-a", reasoning_effort: "high" })
    await expect(host.request({ method: "set_model", conversationId: selectedId,
      selection: { model_id: "model-b", reasoning_effort: "high" } })).rejects.toMatchObject({
      operation: "model_active",
    })
    expect(JSON.parse(await readFile(join(directory, "model_active.json"), "utf8")))
      .toEqual({ model_id: "model-a", reasoning_effort: "high" })
  } finally {
    await host?.close()
    await rm(temporary, { recursive: true, force: true })
  }
}, 15000)

test("active model storage treats absent as new, and rejects invalid or unavailable data without overwriting it", async () => {
  const temporary = await mkdtemp(join(root, ".verify-audit", "desktop-model-read-"))
  try {
    expect(await readActiveModel(temporary, models)).toBeNull()
    const path = join(temporary, "model_active.json")
    await writeFile(path, "{broken-json", "utf8")
    await expect(readActiveModel(temporary, models)).rejects.toThrow()
    await writeFile(path, JSON.stringify({ model_id: "no-longer-available" }))
    await expect(readActiveModel(temporary, models)).rejects.toMatchObject({
      operation: "model_active",
    })
    expect(() => validateActiveModel({ model_id: "model-a" }, models)).toThrow()
    await writeActiveModel(temporary, { model_id: "model-a", reasoning_effort: "high" })
    expect(await readActiveModel(temporary, models)).toEqual({ model_id: "model-a", reasoning_effort: "high" })
  } finally { await rm(temporary, { recursive: true, force: true }) }
})
