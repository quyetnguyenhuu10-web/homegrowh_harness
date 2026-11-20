import { isTextAppearance } from "@hh/desktop-protocol"
import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { createConversationStore } from "../../../lib/conversation-store/dist/index.js"
import { createDesktopHost } from "../../../backend/src/backend/host.public.js"
import { readConfig } from "../../../backend/src/backend/config.js"
import { createUiState } from "../../../backend/src/backend/ui_state.js"
import type { PluginHandle, PluginRegistry } from "../../../package/chat-workspace/internal/session/dist/session.public.js"
import type { Bootstrap } from "@hh/desktop-protocol"

const root = resolve(import.meta.dir, "../../..")

test("last opened conversation survives restart, even across repositories; explicit selection wins", async () => {
  await mkdir(join(root, ".verify-audit"), { recursive: true })
  const temporary = await mkdtemp(join(root, ".verify-audit", "desktop-recent-conversation-"))
  const workspace = join(temporary, "repo-a")
  const anotherWorkspace = join(temporary, "repo-b")
  await mkdir(workspace)
  await mkdir(anotherWorkspace)
  const config = await readConfig({ root, workspace, databaseRoot: join(temporary, "db"),
    runtimePath: join(root, "configs/runtimev2.toml") })
  const model = { model_id: "fixture", name: "Fixture", provider: "fixture",
    context_limit: 8000, reasoning_efforts: [] }
  const modelPlugin: PluginHandle = { async invoke(name) {
    return { value: name === "list_models" ? [model] : model, error: null }
  } }
  const registry: PluginRegistry = { async resolve(capability) {
    return { value: capability === "database.events" ? createConversationStore() : modelPlugin, error: null }
  } }
  let host: Awaited<ReturnType<typeof createDesktopHost>> | undefined
  const statePath = join(config.databaseRoot, "tmp", "chat-workspace-ui.json")
  const selected = async () => (await host!.request({ method: "bootstrap" }) as Bootstrap).selectedId
  try {
    host = await createDesktopHost(config, registry, () => {})
    const first = await selected()
    const second = await host.request({ method: "create", repositoryPath: anotherWorkspace }) as { id: string }
    await host.request({ method: "open", conversationId: first, viewId: "first-view" })
    await host.request({ method: "open", conversationId: second.id, viewId: "second-view" })
    expect(JSON.parse(await readFile(statePath, "utf8")).recentConversationId).toBe(second.id)
    await expect(host.request({ method: "open", conversationId: "missing", viewId: "invalid" }))
      .rejects.toMatchObject({ operation: "conversation" })
    expect(JSON.parse(await readFile(statePath, "utf8")).recentConversationId).toBe(second.id)
    await host.close()

    // Auto startup must use the exact previous conversation, not the first
    // conversation in the configured workspace.
    host = await createDesktopHost(config, registry, () => {})
    expect(await selected()).toBe(second.id)
    await host.close()

    const explicit = await readConfig({ root, workspace, databaseRoot: config.databaseRoot,
      conversationId: first, runtimePath: config.runtimePath })
    host = await createDesktopHost(explicit, registry, () => {})
    expect(await selected()).toBe(first)
    // Bootstrap alone does not replace the remembered conversation.
    expect(JSON.parse(await readFile(statePath, "utf8")).recentConversationId).toBe(second.id)
    await host.close()

    host = await createDesktopHost(config, registry, () => {})
    expect(await selected()).toBe(second.id)
    await host.request({ method: "delete_conversation", conversationId: second.id })
    expect(JSON.parse(await readFile(statePath, "utf8")).recentConversationId).toBe(first)
    await host.close()
    host = await createDesktopHost(config, registry, () => {})
    expect(await selected()).toBe(first)
    await host.close()
    // A stale ID left behind by an external deletion is ignored, not recreated.
    await (await createUiState(config.databaseRoot, isTextAppearance)).setConversation(second.id)
    host = await createDesktopHost(config, registry, () => {})
    expect(await selected()).toBe(first)
  } finally {
    await host?.close()
    await rm(temporary, { recursive: true, force: true })
  }
}, 20000)
