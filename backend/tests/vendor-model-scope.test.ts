import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { createHostModels } from "../../package/chat-workspace/src/backend/model_catalog.public.js"
import * as legacyModelPolicy from "../../package/chat-workspace/src/backend/legacy_model.public.js"
import { readConfig } from "../src/backend/config.js"
import type { ConversationOwner } from "../../package/chat-workspace/src/backend/legacy_catalog.public.js"
import type { PluginHandle } from "../../package/chat-workspace/internal/session/dist/session.public.js"
import { error, object } from "@hh/desktop-protocol"
import { normalize_error } from "@hh/error-contract"

const root = resolve(import.meta.dir, "../..")
test("vendor model scope is enforced by backend; missing models retain their saved IDs and reasoning", async () => {
  const directory = await mkdtemp(join(root, ".verify-audit/vendor-models-"))
  try {
    const config = await readConfig({ root, workspace: root, databaseRoot: directory,
      runtimePath: join(root, "configs/runtimev2.toml") }, { error, object })
    const staticModel = { model_id: "ordinary", name: "Ordinary", provider: "openai", reasoning_efforts: [] }
    const plugin: PluginHandle = { async invoke(name) { return { value: name === "list_models" ? [staticModel] : staticModel, error: null } } }
    const models = await createHostModels(config, plugin, { protocols: { mock: {
      transport_provider: "openai", request: { endpoint: "/v1/responses" },
    } } }, () => {}, { error, object, normalizeError: normalize_error },
    undefined, legacyModelPolicy)
    const owner: ConversationOwner = { id: "c", directory, repositoryFile: join(directory, "repo.json"),
      databaseFile: "conversation.db", repositoryPath: root, title: "Chat", chat_vendor: { extension_id: "vendor" } }
    expect(models.modelsFor(owner)).toEqual([])
    expect(() => models.validateModel(owner, { model_id: "ordinary" })).toThrow()
    expect(() => models.saveModel(owner, { model_id: "ordinary" })).toThrow()
    models.extensionModels.reserve([{ extensionId: "vendor", prefixes: ["vendor/"] },
      { extensionId: "other", prefixes: ["other/"] }])
    const definition = { model_id: "vendor/model", name: "Vendor model", provider_id: "vendor",
      protocol_id: "mock", transport_id: "http_sse" as const, credential_id: "vendor/local",
      active_endpoint: "http://localhost/v1/responses", context_limit: 10000, compact_threshold: 8000,
      include_thinking_in_history: false, reasoning_efforts: ["high"], reasoning_effort: "high" }
    models.extensionModels.register("vendor", [definition])
    models.extensionModels.register("other", [{ ...definition, model_id: "other/model", provider_id: "other", credential_id: "other/local" }])
    await models.reloadModels()
    expect(models.modelsFor(owner).map(item => item.model_id)).toEqual(["vendor/model"])
    expect(models.modelsFor(owner)[0]?.extension_id).toBe("vendor")
    expect(models.validateModel(owner, { model_id: "vendor/model", reasoning_effort: "high" })).toEqual({ model_id: "vendor/model", reasoning_effort: "high" })
    expect(() => models.validateModel(owner, { model_id: "other/model", reasoning_effort: "high" })).toThrow()
    expect(() => models.validateModel(owner, { model_id: "vendor/model", reasoning_effort: "low" })).toThrow()
    const saved = { model_id: "vendor/deleted", reasoning_effort: "high" }
    await writeFile(join(directory, "model_active.json"), JSON.stringify(saved))
    expect(await models.openModel(owner)).toEqual(saved)
    expect(JSON.parse(await readFile(join(directory, "model_active.json"), "utf8"))).toEqual(saved)
    const ordinary = { ...owner, chat_vendor: undefined }
    expect(await models.openModel(ordinary)).toEqual({ model_id: "ordinary" })
    expect(models.validateModel(ordinary, { model_id: "ordinary" })).toEqual({ model_id: "ordinary" })
  } finally { await rm(directory, { recursive: true, force: true }) }
})
