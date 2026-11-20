import { expect, test } from "bun:test"
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { createConversationStore } from "../../../lib/conversation-store/dist/index.js"
import { createDesktopHost } from "../../../backend/src/backend/host.public.js"
import { readConfig } from "../../../backend/src/backend/config.js"
import type { PluginHandle, PluginRegistry } from "../../../package/chat-workspace/internal/session/dist/session.public.js"
import type { Bootstrap, HostEvent } from "@hh/desktop-protocol"

const root = resolve(import.meta.dir, "../../..")
const ok = (value: unknown) => ({ value, error: null })

for (const heldStage of ["map_static_config", "build_session_config", "register_session"] as const)
test(`Cancel while ${heldStage} never returns finishes before a native Session exists`, async () => {
  const temporary = await mkdtemp(join(root, ".verify-audit", "cancel-before-native-"))
  const workspace = join(temporary, "repo")
  await mkdir(workspace)
  const config = await readConfig({ root, workspace,
    runtimePath: join(root, "configs/runtimev2.toml"), databaseRoot: join(temporary, "db") })
  let unblock!: (value: { value: unknown; error: null }) => void
  const heldConfig = new Promise<{ value: unknown; error: null }>(done => { unblock = done })
  let heldRequests = 0
  let nativeRegistrations = 0
  let closedRuntimes = 0
  const session: PluginHandle = { async invoke(name) {
    if (name === heldStage) { heldRequests++; return heldConfig }
    if (name === "map_static_config") return ok({ model: { url: "http://localhost/v1/responses" } })
    if (name === "build_session_config") return ok({
      model: { id: "m", url: "http://localhost/v1/responses", credential_signature: "fixture" },
      conversation: { history: [], current: { messages: [] }, compaction_prompt: "" },
      runtime: { workspace_path: workspace, runtime_path: config.runtimePath, session_timeout_ms: -1 },
      protocol: { registry_path: join(root, "configs/model_protocol.json") },
      tools: { definitions: [], result_timeout_ms: 1000 },
      context: { limit_tokens: 100000, compact_threshold_tokens: 90000 },
    })
    if (name === "open_persistent_runtime") {
      nativeRegistrations++
      return ok({ runtime_id: 1n, next_command_id: 1n })
    }
    if (name === "close_runtime") { closedRuntimes++; return ok(true) }
    if (name === "register_session") nativeRegistrations++
    throw Error(`Unexpected native Session call: ${name}`)
  } }
  const model = { model_id: "m", provider: "openai", name: "Fixture",
    reasoning_efforts: [], context_limit: 10000 }
  const catalog: PluginHandle = { async invoke(name) {
    return ok(name === "list_models" ? [model] : model)
  } }
  const registry: PluginRegistry = { async resolve(capability) {
    return { value: capability === "database.events" ? createConversationStore()
      : capability === "session.runtime" ? session : catalog, error: null }
  } }
  const events: HostEvent[] = []
  const host = await createDesktopHost(config, registry, event => events.push(event))
  try {
    const bootstrap = await host.request({ method: "bootstrap" }) as Bootstrap
    const owner = bootstrap.selectedId
    expect(await host.request({ method: "send", input: { type: "send", id: "preflight-send",
      conversationId: owner, text: "provider never responds",
      items: { model_id: "m", access: "none" } } })).toMatchObject({ accepted: true })
    for (let n = 0; n < 250; n++) { if (heldRequests !== 0) break; await Bun.sleep(10) }
    expect(heldRequests).toBe(1)
    const cancel = await host.request({ method: "cancel", conversationId: owner })
    expect(cancel).toMatchObject({ accepted: true, sendId: "preflight-send" })
    for (let n = 0; n < 250 && !events.some(event => event.type === "activity"
      && event.activity.status === "completed"); n++) await Bun.sleep(10)
    expect(events.some(event => event.type === "activity" && event.activity.status === "completed"))
      .toBe(true)
    expect(nativeRegistrations).toBe(heldStage === "register_session" ? 1 : 0)
    expect(closedRuntimes).toBe(heldStage === "register_session" ? 1 : 0)
    expect(events.some(event => event.type === "error")).toBe(false)
  } finally {
    unblock(ok({ model: { url: "http://localhost/v1/responses" } }))
    await host.close()
    await rm(temporary, { recursive: true, force: true })
  }
}, 15000)
