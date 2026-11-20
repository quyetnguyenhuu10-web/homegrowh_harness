import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createLibraryRegistry } from "../../../backend/src/runtime.public.js"

test("Chat Workspace calls SQLite through its direct public library without any manifest or Plugin Service", async () => {
  const folder = await mkdtemp(join(tmpdir(), "hh-chat-lib-"))
  // The real Desktop bootstrap supplies this trusted configuration root to its
  // isolated Conversation Store Worker; source tests must supply it as well.
  const previousRoot = process.env.HH_DESKTOP_ROOT
  process.env.HH_DESKTOP_ROOT = resolve(import.meta.dir, "../../..")
  const registry = createLibraryRegistry()
  try {
    const resolved = await registry.resolve("database.events")
    expect(resolved.error).toBeNull()
    if (resolved.error !== null) throw resolved.error
    const event = { kind: "event", sequence: 1n, timestamp_ms: 100n, level: 2,
      source: "provider", type: "finished", data: {}, references: [] }
    const stored = await resolved.value.invoke("append", { directory: folder, file: "conversation.db", event })
    expect(stored.error).toBeNull()
    const all = await resolved.value.invoke("read_all", { directory: folder, file: "conversation.db" })
    expect(all).toMatchObject({ error: null, value: [{ ...event, row_position: 1n }] })
    const invalid = await resolved.value.invoke("read_all", { directory: "" })
    expect(invalid.error?.type).toBeDefined()
    const unknown = await registry.resolve("unknown.capability")
    expect(unknown.error?.type).toBe("dependency_error")
    const declined = await resolved.value.invoke("other_provider_api", {})
    expect(declined.error?.type).toBe("validation_error")
  } finally {
    registry.close()
    if (previousRoot === undefined) delete process.env.HH_DESKTOP_ROOT
    else process.env.HH_DESKTOP_ROOT = previousRoot
    await rm(folder, { recursive: true, force: true })
  }
})

test("Session model and runtime use independent public library handles", async () => {
  const registry = createLibraryRegistry()
  try {
    const model = await registry.resolve("session.model")
    const runtime = await registry.resolve("session.runtime")
    expect(model.error).toBeNull()
    expect(runtime.error).toBeNull()
    if (model.error || runtime.error) return
    expect((await model.value.invoke("unsupported_api", {})).error?.type).toBe("validation_error")
    expect((await runtime.value.invoke("unsupported_api", {})).error?.type).toBe("validation_error")
    expect(registry.stats()).toEqual({
      database: { active: 0, queued: 0 }, stream: { active: 0, queued: 0 }, control: { active: 0, queued: 0 },
    })
  } finally {
    registry.close()
  }
  expect((await registry.resolve("session.model")).error?.type).toBe("state_error")
})

test("provider promotion is enforced: direct imports, no provider plugin manifests or Loader transport", async () => {
  const root = resolve(import.meta.dir, "../../..")
  for (const provider of ["conversation-store", "session-runtime-v2", "mcp-workspace"]) {
    await expect((await import("node:fs/promises")).stat(join(root, "lib", provider))).resolves.toBeDefined()
    await expect((await import("node:fs/promises")).access(join(root, "plugins", provider, "plugin.json"))).rejects.toBeDefined()
  }
  const bootstrap = await readFile(join(root, "backend/src/runtime.public.ts"), "utf8")
  const registry = await readFile(join(root, "backend/src/runtime.public.ts"), "utf8")
  expect(bootstrap).toContain("createLibraryRegistry()")
  expect(registry).toContain('from "@hh/conversation-store"')
  expect(registry).toContain('from "@hh/session-runtime-v2"')
  expect(bootstrap).toContain('from "@hh/mcp-workspace"')
  const manifest = JSON.parse(await readFile(join(root, "package/chat-workspace/package.json"), "utf8"))
  expect(manifest.dependencies["@hh/mcp-workspace"]).toBe("file:../../lib/mcp-workspace")
  expect(bootstrap + registry).not.toMatch(/startPluginHubService|createRemotePluginRegistry|createPluginService|createLocalPluginRegistry|PluginLoader|plugin\.json/)
})
