import { expect, test } from "bun:test"
import { resolve } from "node:path"
import { sessionModel, sessionRuntime } from "../../../../../lib/session-runtime-v2/dist/index.js"
import { createModelApi } from "../src/lib/model-api.js"
import { createSessionConfigApi } from "../src/lib/session-config-api.js"

const repo = resolve(import.meta.dir, "../../../../..")
const runtimePath = resolve(repo, "configs/runtimev2.toml")

test("CLI Session model and config use the public libraries without a Plugin Service", async () => {
  const [listed, active] = await Promise.all([
    sessionModel.invoke("list_models", { runtime_config_path: runtimePath }),
    sessionModel.invoke("get_active_model", { runtime_config_path: runtimePath }),
  ])
  expect(listed.error).toBeNull()
  expect(active.error).toBeNull()
  expect(Array.isArray(listed.value)).toBe(true)
  expect((active.value as { model_id: string }).model_id).toBeTruthy()

  const modelApi = await createModelApi(sessionModel)
  expect((await modelApi.listModels()).length).toBeGreaterThan(0)
  const current = await modelApi.activeModel()
  expect(current.model_id).toBeTruthy()

  const config = await createSessionConfigApi(sessionRuntime).build(repo, "direct-session-fixture", current.model_id,
    [], { model_id: current.model_id, messages: [{ role: "user", content: "fixture" }] })
  expect(config.conversation.terminal_owner_id).toBe("direct-session-fixture")

  const invalid = await sessionModel.invoke("open_persistent_runtime", {})
  expect(invalid.error?.type).toBe("validation_error")
  const unsupported = await sessionRuntime.invoke("nonexistent_operation", {})
  expect(unsupported.error?.type).toBe("validation_error")
})
