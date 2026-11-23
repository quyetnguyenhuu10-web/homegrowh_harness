import { expect, test } from "bun:test"
import { createHostModels } from "../src/backend/model_catalog.public.js"
import * as modelPolicy from "../src/backend/legacy_model.public.js"
import { error, object } from "@hh/desktop-protocol"
import { normalize_error } from "@hh/error-contract"

test("Chat Workspace owns settings model projection, reasoning, extension registration and bootstrap revisions", async () => {
  let staticReads = 0
  let available = [{ model_id: "settings/default", name: "Settings Model", provider: "native",
    reasoning_efforts: ["low", "high"], reasoning_effort: "high" }]
  const events: unknown[] = []
  const owner = await createHostModels({ runtimePath: "runtimev2.toml" }, {
    async invoke(name) {
      if (name === "list_models") { staticReads++; return { value: available, error: null } }
      if (name === "get_active_model") return { value: available[0], error: null }
      throw Error(`Unexpected model operation: ${name}`)
    },
  }, { protocols: { responses: { transport_provider: "openai", request: { endpoint: "/v1/responses" } } } },
  event => events.push(event), { error, object, normalizeError: normalize_error }, undefined, modelPolicy)

  const initial = owner.bootstrapCatalog()
  expect(initial.models?.map(model => model.model_id)).toEqual(["settings/default"])
  expect(initial.models?.[0]?.reasoning_efforts).toEqual(["low", "high"])
  expect(initial.models?.[0]?.reasoning_effort).toBe("high")
  expect(owner.bootstrapCatalog(initial.modelCatalogToken).models).toBeUndefined()
  expect(staticReads).toBe(1)

  await owner.reserveNamespaces([{ extensionId: "sample-ext", prefixes: ["sample-ext/"] }])
  const registered = await owner.registerExtension("sample-ext", [{
    model_id: "sample-ext/one", name: "Dynamic Extension", provider_id: "sample-ext",
    protocol_id: "responses", transport_id: "http_sse", credential_id: "sample-ext/local",
    active_endpoint: "https://example.org/v1/responses", context_limit: 10000,
    compact_threshold: 8000, include_thinking_in_history: false,
    reasoning_efforts: ["medium", "high"], reasoning_effort: "medium",
  }])
  expect(registered).toEqual({ extensionId: "sample-ext", models: 1 })
  const afterRegistration = owner.bootstrapCatalog(initial.modelCatalogToken)
  expect(afterRegistration.models?.map(model => model.model_id))
    .toEqual(["settings/default", "sample-ext/one"])
  expect(afterRegistration.models?.[1]?.reasoning_effort).toBe("medium")
  expect(afterRegistration.models?.[1]?.reasoning_efforts).toEqual(["medium", "high"])
  expect(afterRegistration.modelCatalogRevision).toBeGreaterThan(initial.modelCatalogRevision)
  expect(events.some(event => (event as { type?: string }).type === "model_catalog")).toBe(true)
  await expect(owner.unregisterExtension("sample-ext", () => true)).rejects.toMatchObject({
    operation: "models_unregister",
  })
  expect(owner.bootstrapCatalog().models?.some(model => model.model_id === "sample-ext/one")).toBe(true)
  expect(await owner.unregisterExtension("sample-ext", () => false)).toEqual({ removed: true })
  expect(owner.bootstrapCatalog().models?.map(model => model.model_id)).toEqual(["settings/default"])

  available = [{ ...available[0]!, name: "Updated Settings Model" }]
  await owner.refreshCatalog()
  expect(staticReads).toBe(2)
  expect(owner.bootstrapCatalog().models?.[0]?.name).toBe("Updated Settings Model")
})
