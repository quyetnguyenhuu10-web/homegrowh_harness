import { expect, test } from "bun:test"
import { resolve } from "node:path"
import { createPluginService } from "../../../package/plugin/src/service/service.js"

test("Session V2 build_session_config accepts named inputs including terminal_owner_id", async () => {
  const root = resolve(import.meta.dir, "../../..")
  const runtime = resolve(root, "configs/runtimev2.toml")
  const loaded = await createPluginService(resolve(root, "plugins"))
  expect(loaded.error).toBeNull()
  if (loaded.error !== null) throw loaded.error
  const selected = await loaded.value.dispatch({
    method: "resolve", capability: "session.model", id: "resolve-model",
    reply_address: "test.reply",
  })
  expect(selected.error).toBeNull()
  if (selected.error !== null) throw selected.error
  const modelHandle = selected.value as { instance_id: string; generation: number }
  const active = await loaded.value.dispatch({
    method: "invoke", instance_id: modelHandle.instance_id, generation: modelHandle.generation,
    capability: "session.model", name: "get_active_model",
    input: { runtime_config_path: runtime },
    id: "get_active_model", reply_address: "test.reply",
  })
  expect(active.error).toBeNull()
  if (active.error !== null) throw active.error
  const model = active.value as { model_id: string }

  const ownerId = "cli-v2-api26-test"
  const runtimeSelected = await loaded.value.dispatch({
    method: "resolve", capability: "session.runtime", id: "resolve-runtime",
    reply_address: "test.reply",
  })
  expect(runtimeSelected.error).toBeNull()
  if (runtimeSelected.error !== null) throw runtimeSelected.error
  const runtimeHandle = runtimeSelected.value as { instance_id: string; generation: number }
  const mapped = await loaded.value.dispatch({
    method: "invoke", instance_id: runtimeHandle.instance_id,
    generation: runtimeHandle.generation, capability: "session.runtime",
    name: "build_session_config",
    input: {
      workspace_path: root, runtime_config_path: runtime, model_id: model.model_id,
      history: [], session_current: {
        model_id: model.model_id, messages: [{ role: "user", content: "fixture" }],
      },
      terminal_owner_id: ownerId,
      conversation_db_path: resolve(root, "build", ownerId),
    },
    id: "build_session_config", reply_address: "test.reply",
  })
  expect(mapped.error).toBeNull()
  if (mapped.error !== null) throw mapped.error
  const result = mapped.value as {
    conversation: { terminal_owner_id: string }; runtime: { runtime_path: string }
  }
  expect(result.conversation.terminal_owner_id).toBe(ownerId)
  expect(result.runtime.runtime_path).toBe(runtime)
})
