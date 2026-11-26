import assert from "node:assert/strict"
import { test } from "node:test"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const read = path => readFileSync(resolve(root, path), "utf8")

/** The former single-process Electron Node bootstrap is retired. Real Root
 * and Chat processes are exercised independently by the Root process tests
 * and tests/desktop-renderer/test/workspace-service-process.test.mjs. */
test("Desktop connects to independent Chat HTTP and Root remains a capability provider", () => {
  const launcher = read("host/runtime/src/desktop_host.workspace_runtime.support_public.ts")
  const runtime = read("host/runtime/src/runtime.public.ts")
  const client = read("host/runtime/src/client.public.ts")
  const control = read("host/runtime/src/control.public.ts")
  const host = read("host/desktop/src/desktop_host.public.ts")
  const descriptor = read("plugins/chat-workspace/src/plugin.public.ts")
  const rootHttp = read("session-backend/src/transport/http.rs")
  const chatHttp = read("workspace-backend/src/transport/renderer_http.rs")
  assert.doesNotMatch(launcher, /spawn\(|node:child_process|--parent-pid/)
  assert.match(launcher, /request\.method\.startsWith\("models_"\) \? chatUrl/)
  assert.match(launcher, /new URL\("\/v1\/chat\/requests", chatUrl\)/)
  assert.match(launcher, /configuredChat\(\)/)
  assert.match(launcher, /descriptor\.runtimeEntry !== "dist\/backend\/workspace_service\.mjs"/)
  assert.match(host, /await runtime\.start\(\)/)
  assert.match(host, /return createRemoteHostRuntime\(hostRuntimeUrl, hostRuntimeToken,/)
  assert.match(host, /return createHostRuntime\(\{ root, profile, argument, extensionHostToken,/)
  assert.match(runtime, /await launchWorkspace\(\)/)
  assert.match(runtime, /return sendChat\(request as DesktopRequest\)/)
  assert.match(client, /safe\(\{ method: "chat_request", request: input \}\)/)
  assert.match(control, /await runtime\.chatRequest\(input\.request\)/)
  assert.doesNotMatch(runtime, /spawn\(|node:child_process|--parent-pid/)
  assert.doesNotMatch(client, /spawn\(|node:child_process|--parent-pid/)
  assert.match(host, /process\.env\.HH_CLI_JOB_BOUND !== "1"/)
  assert.match(host, /spawn\(desktopJobOwner\(root\),/)
  assert.match(descriptor, /runtimeEntry: "dist\/backend\/workspace_service\.mjs"/)
  const manifest = JSON.parse(read("plugins/chat-workspace/plugin.json"))
  const schema = manifest.apis.find(api => api.id === 2)?.output?.properties?.runtimeEntry
  assert.equal(schema?.const, "dist/backend/workspace_service.mjs")
  assert.match(chatHttp, /route == "\/v1\/chat\/requests"/)
  assert.match(chatHttp, /route == "\/v1\/models"/)
  assert.match(rootHttp, /\("GET", "\/v1\/conversations"\) => Route::ListConversations/)
  assert.match(rootHttp, /\("POST", "\/v1\/session\/send"\) => Route::Send/)
  assert.doesNotMatch(rootHttp, /openChatWorkspaceServer|createDesktopHost/)
  assert.doesNotMatch(launcher, /"backend\/dist\/main\.mjs"/)
})

test("Desktop JS build never invokes retired Root npm package", () => {
  const script = read("host/desktop/scripts/build.mjs")
  const packager = read("plugins/chat-workspace/scripts/build-backend.mjs")
  assert.doesNotMatch(script, /npmBuild\([^\n]*["']\.\.\/\.\.\/backend["']/)
  assert.doesNotMatch(packager, /["']backend\/node_modules["']/)
})
