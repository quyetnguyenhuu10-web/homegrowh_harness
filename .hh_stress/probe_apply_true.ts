import { PluginRegistry } from "@hh/plugin-loader"
import { resolve } from "node:path"
import { startMockOpenAIEndpoint } from "../tests/stress/mock_openai_endpoint.js"

const endpoint = await startMockOpenAIEndpoint({ port: 0 })
const loaded = await new PluginRegistry().load(resolve("plugins/session-api/plugin.json"))
if (loaded.error) throw loaded.error
const plugin = loaded.value
async function call(name: string, ...args: unknown[]) {
  const outer = await plugin.call(name, ...args)
  if (outer.error) throw outer.error
  const inner = outer.value as { value: unknown; error: unknown }
  if (inner.error) throw inner.error
  return inner.value as any
}

let runtime: bigint | undefined
try {
  runtime = (await call("open_runtime", resolve("configs/runtime.toml"))).runtime_id
  let command = 0n
  const config = {
    credential_signature: "hh-stress/local",
    history: [],
    session_current: { provider: "openai", model_id: "hh-stress-model", messages: [{ role: "user", content: "apply true probe" }] },
    tool_definitions: [], provider: "openai", endpoint: endpoint.endpoint,
    model_id: "hh-stress-model", context_limit: 200000n, compact_threshold: 180000n,
    tool_result_timeout_ms: 15000, session_timeout_ms: -1, compaction_prompt: "compact",
    workspace_path: resolve("."), settings_path: resolve("configs/runtime.toml"),
    filesystem_access: "read_only", network_access: "internet_client", workspace_registry_mode: "reconcile",
  }
  await call("register_session", runtime, ++command, config, true)
  await call("declare_request", runtime, ++command)
  await call("start_request", runtime, ++command)
  let pathErrors = 0, providerData = 0, finished = false
  for (let index = 0; index < 20000 && !finished; index += 1) {
    const raw = await call("stream_event", runtime)
    if (raw === null) break
    const event = await call("parse_event", raw)
    if (event.source === "sandbox" && event.type === "path_error") pathErrors++
    if (event.source === "provider" && event.type === "data") providerData++
    if (event.type === "request_finished") finished = true
  }
  console.log(JSON.stringify({ pathErrors, providerData, finished, requests: endpoint.stats().requests }))
  try { await call("close", runtime, ++command) } catch {}
  try { await call("close_runtime", runtime) } catch {}
  runtime = undefined
} finally {
  if (runtime !== undefined) { try { await call("close_runtime", runtime) } catch {} }
  await endpoint.close()
}
