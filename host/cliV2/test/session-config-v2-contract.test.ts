import { expect, test } from "bun:test"
import { resolve } from "node:path"
import { PluginRegistry } from "@hh/plugin-loader"

test("Session V2 API 26 accepts all six positional arguments including terminal_owner_id", async () => {
  const root = resolve(import.meta.dir, "../../..")
  const manifest = resolve(root, "plugins/session-api-v2/plugin.json")
  const runtime = resolve(root, "configs/runtimev2.toml")
  const loaded = await new PluginRegistry().load(manifest)
  expect(loaded.error).toBeNull()
  if (loaded.error !== null) throw loaded.error
  const handle = loaded.value
  const active = await handle.call("get_active_model", runtime)
  expect(active.error).toBeNull()
  if (active.error !== null) throw active.error
  const model = active.value as { value: { model_id: string }; error: unknown }
  expect(model.error).toBeNull()

  const ownerId = "cli-v2-api26-test"
  const mapped = await handle.call(
    "build_session_config", root, runtime, model.value.model_id,
    [], { model_id: model.value.model_id, messages: [{ role: "user", content: "fixture" }] },
    ownerId,
  )
  expect(mapped.error).toBeNull()
  if (mapped.error !== null) throw mapped.error
  const result = mapped.value as {
    value: { conversation: { terminal_owner_id: string }; runtime: { runtime_path: string } } | null
    error: unknown
  }
  expect(result.error).toBeNull()
  expect(result.value?.conversation.terminal_owner_id).toBe(ownerId)
  expect(result.value?.runtime.runtime_path).toBe(runtime)
})
