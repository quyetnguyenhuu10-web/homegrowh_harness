import { test, expect } from "bun:test"
import { resolve } from "node:path"
import { createExtensionModelRegistry } from "../src/backend/model_registration.public.js"
import { isRequest } from "../../desktop_protocol/src/protocol.public.js"
import { extensionModels } from "../../../plugins/codex_gateway/src/backend/models.mts"
import { buildSessionConfig } from "../../../lib/session-runtime-v2/src/static_config.public.js"

const root = resolve(import.meta.dir, "../../..")
test("Codex extension's transcript=false survives registration, config mapping and Session wire", async () => {
  const store = createExtensionModelRegistry(() => "openai")
  store.reserve([{ extensionId: "codex-gateway", prefixes: ["codex/"] }])
  const models = extensionModels()
  store.register("codex-gateway", models)
  for (const model of models) {
    const owned = store.get(model.model_id)!
    expect(owned.transcript).toBe(false)
    const built = await buildSessionConfig({ workspace_path: root,
      runtime_config_path: resolve(root, "configs/runtimev2.toml"), model_id: model.model_id,
      model_override: { ...owned, compaction_prompt_path: resolve(root, "COMPACTION.md") },
      history: [], session_current: { messages: [] } })
    expect(built.error).toBeNull()
    expect(built.value?.model.transcript).toBe(false)
    expect(built.value?.model.reasoning_effort).toBe(owned.reasoning_effort)
  }
  const model = models[0]!
  const request = { method: "models_register", extensionId: "codex-gateway",
    hostAuthorization: "a".repeat(72), models: [model] }
  expect(isRequest(request)).toBe(true)
  for (const transcript of ["false", 0, null]) {
    const invalid = { ...model, transcript }
    expect(isRequest({ ...request, models: [invalid] })).toBe(false)
    expect(() => store.register("codex-gateway", [invalid as unknown as typeof model])).toThrow()
    expect(store.get(model.model_id)?.transcript).toBe(false)
  }
})
