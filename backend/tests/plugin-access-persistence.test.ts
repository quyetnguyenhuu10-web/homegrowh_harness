import { expect, test } from "bun:test"
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import { createConversationStore } from "../../lib/conversation-store/dist/index.js"
import { createDesktopHost } from "./legacy_host_fixture.js"
import { readConfig } from "../src/backend/config.js"
import { createLegacyWorkspaceCatalog } from "../../package/chat-workspace/src/backend/legacy_catalog.public.js"
import { error, object, filesystemModes } from "@hh/desktop-protocol"
import { normalize_error } from "@hh/error-contract"
import { createNativeFileLockClient, isFileLockContention } from "@hh/native-file-lock"
import type { PluginHandle, PluginRegistry } from "../../package/chat-workspace/internal/session/dist/session.public.js"
import type { Bootstrap } from "@hh/desktop-protocol"

const { readAccess } = createLegacyWorkspaceCatalog({ error, object, filesystemModes,
  normalizeError: normalize_error, createNativeFileLockClient, isFileLockContention })

const root = resolve(import.meta.dir, "../..")
test("network permission persists per conversation across switching and Host restart", async () => {
  await mkdir(join(root, ".verify-audit"), { recursive: true })
  const folder = await mkdtemp(join(root, ".verify-audit", "desktop-access-resume-"))
  const workspace = join(folder, "repo")
  await mkdir(workspace)
  const config = await readConfig({ root, workspace, databaseRoot: join(folder, "db"),
    runtimePath: join(root, "configs/runtimev2.toml") })
  const database: PluginHandle = createConversationStore()
  const model = { model_id: "fixture", provider: "fixture", name: "Fixture", reasoning_efforts: [] }
  const modelPlugin: PluginHandle = { async invoke(name) {
    return { value: name === "list_models" ? [model] : model, error: null }
  } }
  const registry: PluginRegistry = { async resolve(capability) {
    return { value: capability === "database.events" ? database : modelPlugin, error: null }
  } }
  let host: Awaited<ReturnType<typeof createDesktopHost>> | undefined
  try {
    host = await createDesktopHost(config, registry, () => {}, undefined, undefined)
    const first = (await host.request({ method: "bootstrap" }) as Bootstrap).selectedId
    const path = join(config.databaseRoot, basename(workspace), first, "repo.json")
    expect(await host.request({ method: "get_access", conversationId: first })).toBe("none")
    expect(await host.request({ method: "get_filesystem_mode", conversationId: first })).toBe("workspace_rw_deny")
    expect(await host.request({ method: "get_host_loopback", conversationId: first })).toBe(false)
    await host.request({ method: "set_access", conversationId: first, access: "internet_client" })
    await host.request({ method: "set_filesystem_mode", conversationId: first, mode: "workspace_rw_ask" })
    await host.request({ method: "set_host_loopback", conversationId: first, enabled: true })
    expect(await host.request({ method: "get_access", conversationId: first })).toBe("internet_client")
    expect(await host.request({ method: "get_filesystem_mode", conversationId: first })).toBe("workspace_rw_ask")
    expect(await host.request({ method: "get_host_loopback", conversationId: first })).toBe(true)
    expect(JSON.parse(await readFile(path, "utf8")).repository).toMatchObject({
      access: "internet_client", filesystem_access: "read_write", network_access: "internet_client",
      filesystem_mode: "workspace_rw_ask", host_loopback: true,
    })
    const second = await host.request({ method: "create", repositoryPath: workspace }) as { id: string }
    expect(await host.request({ method: "get_access", conversationId: second.id })).toBe("none")
    expect(await host.request({ method: "get_filesystem_mode", conversationId: second.id })).toBe("workspace_rw_deny")
    expect(await host.request({ method: "get_host_loopback", conversationId: second.id })).toBe(false)
    await host.request({ method: "open", conversationId: second.id, viewId: "other" })
    await host.request({ method: "open", conversationId: first, viewId: "again" })
    expect(await host.request({ method: "get_access", conversationId: first })).toBe("internet_client")
    expect(await host.request({ method: "get_filesystem_mode", conversationId: first })).toBe("workspace_rw_ask")
    expect(await host.request({ method: "get_host_loopback", conversationId: first })).toBe(true)
    await host.close()
    host = undefined
    host = await createDesktopHost(config, registry, () => {}, undefined, undefined)
    expect(await host.request({ method: "get_access", conversationId: first })).toBe("internet_client")
    expect(await host.request({ method: "get_access", conversationId: second.id })).toBe("none")
    expect(await host.request({ method: "get_filesystem_mode", conversationId: second.id })).toBe("workspace_rw_deny")
    expect(await host.request({ method: "get_host_loopback", conversationId: second.id })).toBe(false)
    expect(await readAccess(path, workspace, [
      { id: "none", filesystem_access: "read_write", network_access: "none" },
      { id: "internet_client", filesystem_access: "read_write", network_access: "internet_client" },
    ], config.nativeExecutable)).toMatchObject({ id: "internet_client" })
    await expect(host.request({ method: "set_access", conversationId: first, access: "unsupported" }))
      .rejects.toMatchObject({ operation: "set_access" })
    expect(await host.request({ method: "get_access", conversationId: first })).toBe("internet_client")
    await expect(host.request({ method: "set_filesystem_mode", conversationId: first,
      mode: "invalid" as "workspace_rw_deny" })).rejects.toMatchObject({ operation: "set_filesystem_mode" })
    await expect(host.request({ method: "set_host_loopback", conversationId: first,
      enabled: "yes" as unknown as boolean })).rejects.toMatchObject({ operation: "set_host_loopback" })
    expect(await host.request({ method: "get_host_loopback", conversationId: first })).toBe(true)
    await host.request({ method: "set_host_loopback", conversationId: first, enabled: false })
    expect(await host.request({ method: "get_host_loopback", conversationId: first })).toBe(false)
  } finally {
    await host?.close()
    await rm(folder, { recursive: true, force: true })
  }
}, 20000)
