import { expect, test } from "bun:test"
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import { serialize } from "node:v8"
import { createConversationStore, STORE_OPERATIONS } from "../../../lib/conversation-store/dist/index.js"
import { createDesktopHost } from "../../../package/chat-workspace/src/backend/host.public.js"
import { readConfig } from "../../../package/chat-workspace/src/backend/config.js"
import { openRemoteStore } from "./store-service.fixture.js"
import { object, type HostEvent } from "../src/protocol.js"
import type { PluginHandle, PluginRegistry } from "../../../package/chat-workspace/internal/session/dist/session.public.js"

const root = resolve(import.meta.dir, "../../..")

test("direct Store restores >16 MiB using bounded pages/checkpoints, never read_all during history projection", async () => {
  const temporary = await mkdtemp(join(root, ".verify-audit/history-pages-")), workspace = join(temporary, "repo")
  await mkdir(workspace)
  const config = await readConfig({ root, workspace, runtimePath: resolve(root, "configs/runtimev2.toml"), databaseRoot: join(temporary, "db") })
  const remote = await openRemoteStore()
  let host: Awaited<ReturnType<typeof createDesktopHost>> | undefined
  try {
    const resolved = await remote.registry.resolve("database.events")
    if (resolved.error) throw resolved.error
    const calls: string[] = [], pagePositions: string[] = [], committedPositions: string[] = [], pageBytes: number[] = []
    let interruptSecondPage = true, writes = 0
    const database: PluginHandle = { async invoke(name, input) {
      calls.push(name)
      if (name === "apply_display_cache_delta" && ++writes === 2 && interruptSecondPage) {
        interruptSecondPage = false
        throw { source: "fixture", operation: "page_commit", type: "interrupted", message: "Interrupted between pages", data: [], causes: [] }
      }
      const reply = await resolved.value.invoke(name, input)
      if (name === "read_display_cache_delta" && reply.error === null && object(reply.value) && Array.isArray(reply.value.events)) {
        pageBytes.push(serialize(reply).byteLength)
        for (const event of reply.value.events) if (object(event)) pagePositions.push(String(event.row_position))
      }
      if (name === "apply_display_cache_delta" && reply.error === null) {
        const first = Number(input.expected_position), last = Number(input.through_position)
        for (let position = first + 1; position <= last; position++) committedPositions.push(String(position))
      }
      return reply
    } }
    const summary = { model_id: "fixture", name: "Fixture", provider: "fixture", context_limit: 8192, reasoning_efforts: [] }
    const model: PluginHandle = { async invoke(name) {
      if (name === "list_models") return { value: [summary], error: null }
      if (name === "get_active_model") return { value: summary, error: null }
      throw Error("Unexpected model API in history restore")
    } }
    const registry: PluginRegistry = { async resolve(capability) {
      return { value: capability === "database.events" ? database : model, error: null }
    } }
    const emitted: HostEvent[] = []
    host = await createDesktopHost(config, registry, event => emitted.push(event),
      undefined, undefined)
    const bootstrap: unknown = await host.request({ method: "bootstrap" })
    if (!object(bootstrap) || typeof bootstrap.selectedId !== "string") throw Error("Missing active conversation")
    const owner = bootstrap.selectedId
    const directory = join(config.databaseRoot, basename(workspace), owner)
    const databaseStore = createConversationStore()
    const dbInput = { directory, file: "conversation.db" }
    // Seed a legacy raw event larger than one frame directly via Store.
    // History reads below cross the serialized, size-capped fixture.
    for (let index = 0; index < 14; index++) {
      const reply = await databaseStore.invoke(STORE_OPERATIONS.append, { ...dbInput,
        event: { kind: "event", sequence: index + 1, timestamp_ms: index + 1, source: "host_desktop", level: 2,
          type: "user_message", references: [], data: { content: String.fromCharCode(65 + index).repeat(2 * 1024 * 1024),
          input_id: `large-${index}`, provider: "fixture", model_id: "fixture" } } })
      if (reply.error) throw Error("Fixture event was not appended")
    }
    await databaseStore.invoke(STORE_OPERATIONS.append, { ...dbInput,
      event: { kind: "event", sequence: 15, timestamp_ms: 15, source: "host_desktop", level: 2,
        type: "user_message", references: [], data: { input_id: "preserved", content: "History survived",
          provider: "fixture", model_id: "fixture" } } })

    await databaseStore.invoke(STORE_OPERATIONS.append, { ...dbInput,
      event: { kind: "event", sequence: 16, timestamp_ms: 16, source: "session_runtime", level: 2,
        type: "command_finished", references: [], data: { command: "close", result: { history: "C".repeat(24 * 1024 * 1024) }, state: "closed" } } })

    // Never use read_all during history projection: it is unbounded.
    expect(calls).not.toContain("read_all")

    let interrupted: unknown
    try { await host.request({ method: "open", conversationId: owner, viewId: "first" }) } catch (cause) { interrupted = cause }
    expect(interrupted).toMatchObject({ source: "fixture", operation: "page_commit" })
    const checkpoint = await resolved.value.invoke("read_display_cache_delta", { ...dbInput, limit: 1 })
    expect(checkpoint).toMatchObject({ error: null, value: { cached_position: "2" } })
    await host.request({ method: "open", conversationId: owner, viewId: "resume" })
    expect(calls).not.toContain("read_all")
    expect(pageBytes.length).toBeGreaterThan(3)
    expect(pageBytes.every(bytes => bytes < 16 * 1024 * 1024)).toBe(true)
    expect(committedPositions).toEqual(Array.from({ length: 16 }, (_, index) => String(index + 1)))
    expect(pagePositions.slice(0, 6)).toEqual(["1", "2", "3", "4", "3", "4"])
    expect(emitted.some(event => JSON.stringify(event).includes("History survived"))).toBe(true)
    const pagesAfterRestore = pagePositions.length
    await host.request({ method: "open", conversationId: owner, viewId: "again" })
    expect(pagePositions.length).toBe(pagesAfterRestore)
    const current = await resolved.value.invoke("read_display_cache_delta", { ...dbInput, limit: 256 })
    expect(current).toMatchObject({ error: null, value: { mode: "delta", cached_position: "16", latest_position: "16", events: [] } })
    expect(remote.frames.every(bytes => bytes < 16 * 1024 * 1024)).toBe(true)
  } finally {
    await host?.close()
    await remote.close()
    await rm(temporary, { recursive: true, force: true })
  }
}, 60000)
