import { resolve } from "node:path"
import { normalize_error } from "@hh/error-contract"
import { createHostRuntime } from "./runtime.public.js"
import { openHostControl } from "./control.public.js"

const root = resolve(import.meta.dirname, "../../..")
const argument = (key: string) => { const index = process.argv.indexOf(key); return index < 0 ? undefined : process.argv[index + 1] }
const extensionHostToken = process.env.HH_CHAT_EXTENSION_HOST_TOKEN
const hostToken = process.env.HH_HOST_RUNTIME_TOKEN
const webToken = process.env.HH_HOST_RUNTIME_WEB_TOKEN
// Consume grants before any PluginRegistry or managed worker can inherit them.
delete process.env.HH_CHAT_EXTENSION_HOST_TOKEN
delete process.env.HH_HOST_RUNTIME_TOKEN
delete process.env.HH_HOST_RUNTIME_WEB_TOKEN
if (!extensionHostToken || !/^[0-9a-f]{64}$/.test(extensionHostToken) || !hostToken || !/^[0-9a-f]{64}$/.test(hostToken))
  throw Error("Host Runtime requires supervisor-owned grants")
process.env.HH_RUNTIME_CONFIG_PATH = resolve(argument("--runtime-config") ?? resolve(root, "configs/runtimev2.toml"))
const runtime = await createHostRuntime({ root, argument,
  profile: resolve(argument("--profile") ?? resolve(root, "host/desktop/.local/profile")),
  extensionHostToken, nodeExecutable: process.execPath })
let control: Awaited<ReturnType<typeof openHostControl>> | undefined
let stopped: Promise<void> | undefined
function stop() {
  return stopped ??= (async () => {
    const failures: unknown[] = []
    try { await control?.close() } catch (cause) { failures.push(cause) }
    try { await runtime.close() } catch (cause) { failures.push(cause) }
    process.stdin.pause()
    if (failures.length) throw { source: "desktop", operation: "host_runtime_shutdown", type: "dependency_error",
      message: "Host Runtime cleanup failed", data: [], causes: failures.map(cause => normalize_error(cause, { source: "desktop", operation: "host_runtime_shutdown" })) }
  })()
}
const report = (cause: unknown) => { process.stderr.write(JSON.stringify(normalize_error(cause, { source: "desktop", operation: "host_runtime" })) + "\n"); process.exitCode = 1 }
let stopping = false
const cancel = () => { stopping = true; void stop().catch(report) }
process.once("SIGINT", cancel); process.once("SIGTERM", cancel)
process.stdin.once("end", cancel); process.stdin.resume()
try {
  control = await openHostControl(runtime, hostToken, webToken)
  if (stopping) { await control.close(); await stop() }
  else {
    process.stdout.write(JSON.stringify({ type: "host_runtime_ready", url: control.url }) + "\n")
    // Launcher owns this process by stdin EOF; HTTP requests have no
    // frontend attachment lifecycle.
  }
} catch (cause) { report(cause); await stop().catch(report) }
