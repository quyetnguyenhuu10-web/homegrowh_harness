import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { resolve } from "node:path"
import { HubChannel } from "../../../lib/message_hub/ts/hub-channel.js"
import {
  createRemotePluginRegistry, startPluginHubService, useRemotePluginRegistry,
} from "../src/lib/plugin-hub-client.js"
import { createModelApi } from "../src/lib/model-api.js"
import { createSessionConfigApi } from "../src/lib/session-config-api.js"

const repo = resolve(import.meta.dir, "../../..")
const executable = resolve(repo, "executable/homegrowth_harness.exe")
const runtimePath = resolve(repo, "configs/runtimev2.toml")

test.skipIf(process.platform !== "win32" || !existsSync(executable)
  || process.env.HH_TEST_PLUGIN_HUB !== "1")(
  "resident Plugin Service resolves capabilities and invokes named objects with one Result", async () => {
    const endpoint = `\\\\.\\pipe\\hh-plugin-test-${randomUUID()}`
    const hub = await HubChannel.own(endpoint, executable)
    let service: Awaited<ReturnType<typeof startPluginHubService>> | undefined
    let registry: Awaited<ReturnType<typeof createRemotePluginRegistry>> | undefined
    try {
      service = await startPluginHubService(hub)
      registry = await createRemotePluginRegistry(hub)
      useRemotePluginRegistry(registry)

      const [first, second] = await Promise.all([
        registry.resolve("session.model"), registry.resolve("session.model"),
      ])
      expect(first.error).toBeNull()
      expect(second.error).toBeNull()
      if (first.error || second.error) throw first.error ?? second.error
      const handle = first.value
      expect(handle.instance_id).toBe(second.value.instance_id)
      expect(handle.generation).toBe(second.value.generation)
      expect(handle.capability).toBe("session.model")
      const [listed, active, invoked] = await Promise.all([
        handle.invoke("list_models", { runtime_config_path: runtimePath }),
        handle.invoke("get_active_model", { runtime_config_path: runtimePath }),
        handle.invoke("get_active_model", { runtime_config_path: runtimePath }),
      ])
      expect(listed.error).toBeNull()
      expect(active.error).toBeNull()
      expect(invoked.error).toBeNull()
      expect(Array.isArray(listed.value)).toBe(true)
      expect((active.value as { model_id: string }).model_id).toBeTruthy()
      expect((invoked.value as { model_id: string }).model_id).toBeTruthy()

      // Model and Session Config APIs use the injected proxy, not a Host PluginRegistry.
      const modelApi = await createModelApi(registry)
      const models = await modelApi.listModels()
      expect(models.length).toBeGreaterThan(0)
      const current = await modelApi.activeModel()
      expect(current.model_id).toBeTruthy()
      const configApi = createSessionConfigApi(registry)
      const config = await configApi.build(repo, "plugin-hub-fixture", current.model_id,
        [], { model_id: current.model_id, messages: [{ role: "user", content: "fixture" }] })
      expect(config.conversation.terminal_owner_id).toBe("plugin-hub-fixture")

      const missing = await registry.resolve("not.registered.capability")
      expect(missing.value).toBeNull()
      expect(missing.error).toMatchObject({
        source: "plugin_service", data: expect.any(Array), causes: expect.any(Array),
      })
      expect(Object.keys(missing.error ?? {}).sort()).toEqual([
        "causes", "data", "message", "operation", "source", "type",
      ])
      // A model capability must not expose another capability's runtime APIs.
      const denied = await handle.invoke("open_persistent_runtime", {
        settings_path: runtimePath, terminal_owner_id: "blocked",
      })
      expect(denied.error).toMatchObject({
        source: "plugin_service", operation: "invoke", type: "protocol_error",
        data: [{ code: "api_not_allowed" }],
      })
      const notFound = await handle.invoke("no_such_api", {})
      expect(notFound.error).toMatchObject({
        source: "plugin_service", operation: "invoke",
      })
    } finally {
      registry?.close()
      if (service) await service.close()
      hub.close()
    }
  }, 45000,
)
