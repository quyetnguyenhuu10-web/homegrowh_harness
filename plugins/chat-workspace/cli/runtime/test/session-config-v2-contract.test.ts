import { expect, test } from "bun:test"
import { resolve } from "node:path"
import { openSessionLibraries } from "../../../test/session-service.fixture.js"

test("CLI resolves direct Session libraries without any Service or manifest", async () => {
  const fixture = openSessionLibraries()
  try {
    const missing = await fixture.registry.resolve("nonexistent.capability")
    expect(missing.value).toBeNull()
    expect(missing.error).toMatchObject({ source: "chat_workspace_libraries", operation: "resolve", type: "dependency_error",
      data: [{ capability: "nonexistent.capability" }], causes: [] })
    const runtime = await fixture.registry.resolve("session.runtime")
    const model = await fixture.registry.resolve("session.model")
    expect(runtime.error).toBeNull()
    expect(model.error).toBeNull()
    if (runtime.error || model.error) throw runtime.error ?? model.error
    expect((await model.value.invoke("close_runtime", {})).error?.type).toBe("validation_error")
  } finally { fixture.close() }
})

test("public Session V2 builds named config with terminal_owner_id through direct library", async () => {
  const root = resolve(import.meta.dir, "../../../../..")
  const runtime = resolve(root, "configs/runtimev2.toml")
  const fixture = openSessionLibraries()
  try {
    const selected = await fixture.registry.resolve("session.model")
    if (selected.error !== null) throw selected.error
    const active = await selected.value.invoke("get_active_model", { runtime_config_path: runtime })
    if (active.error !== null) throw active.error
    const model = active.value as { model_id: string }
    const runtimeSelected = await fixture.registry.resolve("session.runtime")
    if (runtimeSelected.error !== null) throw runtimeSelected.error
    const ownerId = "cli-v2-api26-test"
    const mapped = await runtimeSelected.value.invoke("build_session_config", {
      workspace_path: root, runtime_config_path: runtime, model_id: model.model_id,
      history: [], session_current: {
        model_id: model.model_id, messages: [{ role: "user", content: "fixture" }],
      },
      terminal_owner_id: ownerId,
      conversation_db_path: resolve(root, "build", ownerId),
    })
    expect(mapped.error).toBeNull()
    if (mapped.error !== null) throw mapped.error
    const result = mapped.value as {
      conversation: { terminal_owner_id: string }; runtime: { runtime_path: string }
    }
    expect(result.conversation.terminal_owner_id).toBe(ownerId)
    expect(result.runtime.runtime_path).toBe(runtime)
  } finally { fixture.close() }
})
