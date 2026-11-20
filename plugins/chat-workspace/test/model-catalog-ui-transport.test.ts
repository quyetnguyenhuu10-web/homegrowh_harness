import { expect, test } from "bun:test"
import { createDesktopTransport } from "../../../package/chat-workspace/src/ui/transport.js"
import { error, object } from "@hh/desktop-protocol"
import { is_hh_error, normalize_error } from "@hh/error-contract"
const testTransportProtocol = { error, object, isError: is_hh_error, normalizeError: normalize_error }
import { choicesAt } from "../../../package/chat-workspace/src/ui/presentation.js"

test("opening the model picker reuses the UI option array until models actually change", () => {
  const models = [{ model_id: "model-a", name: "Model A", provider: "openai" }]
  const item = { kind: "model" as const, id: "model_id", label: "Model", models }
  const first = choicesAt([item], 0, [0])
  expect(choicesAt([item], 0, [0])).toBe(first)
  const changed = { ...item, models: [{ model_id: "model-b", name: "Model B", provider: "codex" }] }
  expect(choicesAt([changed], 0, [0])).not.toBe(first)
})

test("UI transport sends models only on the first bootstrap of a catalog version", async () => {
  const token = "9badd294-3ceb-40e8-b5cf-a80bcb7a51b8"
  const requests: Record<string, unknown>[] = []
  const originalFetch = globalThis.fetch
  const model = { model_id: "fixture", name: "Fixture", provider: "openai",
    reasoning_efforts: [] as string[], context_limit: 4096 }
  try {
    globalThis.fetch = async (_url, init) => {
      const envelope = JSON.parse(String(init?.body)) as { request: Record<string, unknown> }
      requests.push(envelope.request)
      const { knownModelCatalogToken } = envelope.request
      const value = { conversations: [], accessOptions: [], selectedId: "a",
        activeModelId: "fixture", activeSends: [], pendingWorkspaceAccess: [],
        modelCatalogToken: token, modelCatalogRevision: 0,
        ...(knownModelCatalogToken === token ? {} : { models: [model] }),
      }
      return new Response(JSON.stringify({ value, error: null }), {
        status: 200, headers: { "Content-Type": "application/json" },
      })
    }
    const first = createDesktopTransport("http://127.0.0.1:44004/session/", testTransportProtocol)
    const boot1 = await first.request({ method: "bootstrap" })
    expect(boot1.error).toBeNull()
    if (boot1.error) throw boot1.error
    const models = (boot1.value as { models: unknown[] }).models
    expect(models).toEqual([model])
    const reopened = createDesktopTransport("http://127.0.0.1:44004/session/", testTransportProtocol)
    const boot2 = await reopened.request({ method: "bootstrap" })
    expect(boot2.error).toBeNull()
    if (boot2.error) throw boot2.error
    expect((boot2.value as { models: unknown[] }).models).toBe(models)
    expect(requests[0]).not.toHaveProperty("knownModelCatalogToken")
    expect(requests[1]?.knownModelCatalogToken).toBe(token)
  } finally { globalThis.fetch = originalFetch }
})
