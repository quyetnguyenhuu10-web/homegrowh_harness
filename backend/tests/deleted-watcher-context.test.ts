import { error, object } from "../../package/chat-workspace/src/protocol.public.js"
import { expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, stat } from "node:fs/promises"
import { join, resolve } from "node:path"
import { createDesktopHost } from "./legacy_host_fixture.js"
import { readConfig } from "../src/backend/config.js"
import type { PluginHandle, PluginRegistry } from "../../package/chat-workspace/internal/session/dist/session.public.js"
import type { Bootstrap, HostEvent } from "../../package/chat-workspace/src/protocol.public.js"

const root = resolve(import.meta.dir, "../..")
const success = (value: unknown) => ({ value, error: null })

test("watcher callback cannot reopen a deleted conversation's repo.json", async () => {
  await mkdir(join(root, ".verify-audit"), { recursive: true })
  const temporary = await mkdtemp(join(root, ".verify-audit", "deleted-watcher-"))
  const workspace = join(temporary, "working-repo")
  const watched = join(temporary, "outside-readonly")
  await mkdir(workspace)
  await mkdir(watched)
  const config = await readConfig({ root, workspace, databaseRoot: join(temporary, "db"),
    runtimePath: join(root, "configs", "runtimev2.toml") }, { error, object })
  const model = { model_id: "fixture", name: "Fixture", provider: "fixture",
    reasoning_efforts: [], context_limit: 8000 }
  const modelPlugin: PluginHandle = { async invoke(name) {
    return success(name === "list_models" ? [model] : model)
  } }
  // The race concerns the watcher/native file lease, not the display cache.
  // Give the viewport an empty, already-indexed history without SQLite work.
  const database: PluginHandle = { async invoke(name) {
    if (name === "read_display_cache_delta") return success({ mode: "delta", cached_position: "0",
      mutation_epoch: "0", cached_terminal_revision: "0", terminal_revision: "0",
      cached_revision: "0", source_revision: "0", latest_position: "0", events: [], terminals: [] })
    if (name === "read_display_cache_page") return success({ rows: [], has_older: false,
      has_newer: false, caught_up: true })
    throw Error(`Unexpected database operation: ${name}`)
  } }
  const registry: PluginRegistry = { async resolve(capability) {
    return { value: capability === "database.events" ? database : modelPlugin, error: null }
  } }
  let host: Awaited<ReturnType<typeof createDesktopHost>> | undefined
  let owner = ""
  let armed = false
  let deleteRequest: Promise<unknown> | undefined
  const failures: HostEvent[] = []
  try {
    host = await createDesktopHost(config, registry, event => {
      if (event.type === "error") failures.push(event)
    }, undefined, undefined, event => {
      if (event.type !== "readonly_folder_changed" || !armed || deleteRequest) return
      // A UI consumer can synchronously initiate deletion from this callback.
      // The old implementation still scheduled a stale watcher reconciliation.
      deleteRequest = host!.request({ method: "delete_conversation", conversationId: owner })
    })
    owner = (await host.request({ method: "bootstrap" }) as Bootstrap).selectedId
    await host.request({ method: "open", conversationId: owner, viewId: "watcher-view" })
    await host.request({ method: "set_read_only_folders", conversationId: owner, paths: [watched] })
    await host.request({ method: "get_read_only_folders", conversationId: owner })
    armed = true
    await Bun.sleep(150)
    await rm(watched, { recursive: true })
    const deadline = Date.now() + 5000
    while (!deleteRequest && Date.now() < deadline) await Bun.sleep(20)
    expect(deleteRequest).toBeDefined()
    expect(await deleteRequest).toMatchObject({ deletedId: owner })
    await Bun.sleep(200) // No delayed watcher callback may open repo.json.
    expect(failures).toEqual([])
    expect(await stat(join(config.databaseRoot, "working-repo", owner)).catch(() => null)).toBeNull()
  } finally {
    if (host) await host.close()
    await rm(temporary, { recursive: true, force: true })
  }
}, 20000)
