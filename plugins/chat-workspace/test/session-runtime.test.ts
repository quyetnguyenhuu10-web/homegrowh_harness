import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { readFile, readdir } from "node:fs/promises"
import { join, resolve } from "node:path"
import { openSessionLibraries } from "./session-service.fixture.js"
import { createDesktopHost } from "../../../package/chat-workspace/src/backend/host.public.js"
import { readConfig } from "../../../package/chat-workspace/src/backend/config.js"

const root = resolve(import.meta.dir, "../../..")

test("Desktop direct library obtains separate Session model/runtime handles and preserves bigint errors", async () => {
  const fixture = openSessionLibraries()
  try {
    const model = await fixture.registry.resolve("session.model")
    const runtime = await fixture.registry.resolve("session.runtime")
    if (model.error) throw model.error
    if (runtime.error) throw runtime.error
    expect(model.value).not.toBe(runtime.value)
    const models = await model.value.invoke("list_models", { runtime_config_path: resolve(root, "configs/runtimev2.toml") })
    expect(models.error).toBeNull()
    expect(Array.isArray(models.value)).toBe(true)
    const parsed = await runtime.value.invoke("parse_event", {
      raw: [9007199254740993n, 9007199254740994n, "sessions_v2", 2, "request_start", [], {}],
    })
    expect(parsed).toMatchObject({ error: null, value: {
      sequence: 9007199254740993n, timestamp_ms: 9007199254740994n,
    } })
    const bad = await runtime.value.invoke("stream_event", { runtime_id: 9223372036854775807n })
    expect(bad.value).toBeNull()
    expect(bad.error?.type).toBe("state_error")
    expect(Object.keys(bad.error ?? {}).sort()).toEqual(["source", "operation", "type", "message", "data", "causes"].sort())
    const blocked = await model.value.invoke("close_runtime", { runtime_id: 1n })
    expect(blocked.error?.type).toBe("validation_error")
  } finally { fixture.close() }
})

test("Desktop forwards missing Session capability errors without a private fallback", async () => {
  const config = await readConfig({ root, workspace: root, runtimePath: resolve(root, "configs/runtimev2.toml") })
  for (const missing of ["session.model", "session.runtime"]) {
    const calls: string[] = []
    const original = { source: "fixture_service", operation: "resolve", type: "dependency_error",
      message: "Missing Session provider", data: [{ capability: missing }], causes: [] }
    await expect(createDesktopHost(config, { async resolve(capability) {
      calls.push(capability)
      if (capability === missing) return { value: null, error: original }
      return { value: { invoke: async () => ({ value: null, error: null }) }, error: null }
    } }, () => {})).rejects.toBe(original)
    expect(calls).toEqual(missing === "session.model"
      ? ["database.events", "session.model"] : ["database.events", "session.model", "session.runtime"])
  }
})

test("Desktop and CLI use public composition without retaining private Session/plugin registries", async () => {
  const scan = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = join(directory, entry.name)
      if (entry.isDirectory()) await scan(file)
      else if (/\.tsx?$/.test(entry.name)) {
        const source = await readFile(file, "utf8")
        expect(source).not.toMatch(/private[\\/]session-api|private_session|privateChatRegistry|private-registry|session-runtime-v2\/src\/|session-runtime-v2\/dist\/(?!index\.js)/)
        expect(source).not.toMatch(/package\/plugin\/src\/(?:loader|index)|new PluginRegistry\(/)
      }
    }
  }
  await scan(join(root, "package/chat-workspace/src/backend"))
  await scan(join(root, "plugins/chat-workspace/cli/runtime/src"))
  const composition = await readFile(join(root, "package/chat-workspace/src/library_registry.public.ts"), "utf8")
  expect(composition).toContain('from "../../../lib/session-runtime-v2/dist/index.js"')
  expect(composition).not.toMatch(/package\/plugin\/src|PluginRegistry\(/)
  expect(existsSync(join(root, "plugins/chat-workspace/private/session-api-v2"))).toBe(false)
  expect(existsSync(join(root, "plugins/chat-workspace/desktop/backend/private_session.ts"))).toBe(false)
  expect(existsSync(join(root, "plugins/chat-workspace/cli/runtime/src/lib/private-registry.ts"))).toBe(false)
})
