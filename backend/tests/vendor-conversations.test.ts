import { error, object } from "../../package/chat-workspace/src/protocol.public.js"
import { expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { createDesktopHost } from "./legacy_host_fixture.js"
import { readConfig } from "../src/backend/config.js"
import { createConversationStore } from "../../lib/conversation-store/dist/index.js"
import type { Bootstrap, Conversation } from "../../package/chat-workspace/src/protocol.public.js"
import type { PluginHandle, PluginRegistry } from "../../package/chat-workspace/internal/session/dist/session.public.js"

const root = resolve(import.meta.dir, "../.."), grant = "a".repeat(72)
test("Host-only vendor create/list/authorize uses the shared catalog and blocks foreign model Send before admission", async () => {
  const temporary = await mkdtemp(join(root, ".verify-audit/vendor-conversations-"))
  const workspace = join(temporary, "repo"), databaseRoot = join(temporary, "db")
  await mkdir(workspace)
  const config = await readConfig({ root, workspace, databaseRoot,
    runtimePath: join(root, "configs/runtimev2.toml") }, { error, object })
  const database = createConversationStore()
  const model = { model_id: "ordinary", provider: "openai", name: "Ordinary", reasoning_efforts: [] }
  const models: PluginHandle = { async invoke(name) { return { value: name === "list_models" ? [model] : model, error: null } } }
  let nativeCalls = 0
  const session: PluginHandle = { async invoke() { nativeCalls++; throw Error("Must not start native") } }
  const registry: PluginRegistry = { async resolve(capability) {
    return { value: capability === "database.events" ? database : capability === "session.runtime" ? session : models, error: null }
  } }
  const host = await createDesktopHost(config, registry, () => {}, undefined, undefined, undefined, grant)
  try {
    const create = { method: "vendor_conversation" as const, action: "create" as const,
      extensionId: "vendor", repositoryPath: workspace }
    await expect(host.request(create)).rejects.toMatchObject({ operation: "vendor_conversation" })
    const created = await host.request({ ...create, hostAuthorization: grant }) as { conversationId: string }
    const bootstrap = await host.request({ method: "bootstrap" }) as Bootstrap
    const conversation = bootstrap.conversations.find(item => item.id === created.conversationId)!
    expect(conversation.chat_vendor).toEqual({ extension_id: "vendor" })
    const list = await host.request({ ...create, action: "list", hostAuthorization: grant }) as Conversation[]
    expect(list.map(item => item.id)).toEqual([created.conversationId])
    await expect(host.request({ method: "vendor_conversation", action: "authorize", extensionId: "other",
      conversationId: created.conversationId, hostAuthorization: grant })).rejects.toMatchObject({ operation: "vendor_conversation" })
    const ordinary = bootstrap.conversations.find(item => !item.chat_vendor)!
    await expect(host.request({ method: "vendor_conversation", action: "authorize", extensionId: "vendor",
      conversationId: ordinary.id, hostAuthorization: grant })).rejects.toMatchObject({ operation: "vendor_conversation" })
    const metadata = JSON.parse(await readFile(join(databaseRoot, "repo", created.conversationId, "repo.json"), "utf8"))
    expect(metadata.chat_vendor).toEqual({ extension_id: "vendor" })
    expect(metadata.repository.access).toBe("none")
    expect(metadata.repository.network_access).toBe("none")
    await expect(host.request({ method: "send", input: { type: "send", id: "foreign-model", text: "No",
      conversationId: created.conversationId, items: { model_id: "ordinary", access: "none" } } })).rejects.toMatchObject({ operation: "model_active" })
    expect(nativeCalls).toBe(0)
    expect((await host.request({ method: "bootstrap" }) as Bootstrap).activeSends).toEqual([])
  } finally { await host.close(); await rm(temporary, { recursive: true, force: true }) }
})
