import assert from "node:assert/strict"
import { test } from "node:test"
import { readFileSync, existsSync, readdirSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const read = path => readFileSync(resolve(root, path), "utf8")

test("Desktop only consumes the independent Rust Host HTTP capability; Chat and Root remain independent", () => {
  const host = read("host/desktop/src/desktop_host.public.ts")
  const client = read("host/desktop/src/host_runtime_client.public.ts")
  const workspace = read("host/runtime/src/workspace.rs")
  const runtime = read("host/runtime/src/runtime.rs")
  const rootHttp = read("session-backend/src/transport/http.rs")
  const chatHttp = read("workspace-backend/src/transport/renderer_http.rs")
  const supervisor = read("scripts/start-all.mjs")
  assert.match(host, /Missing Rust Host Runtime capability/)
  assert.match(host, /return createRemoteHostRuntime\(hostRuntimeUrl, hostRuntimeToken\)/)
  assert.doesNotMatch(host, /createHostRuntime|\.\.\/\.\.\/runtime\/src/)
  assert.match(client, /safe\(\{ method: "chat_request", request: input \}\)/)
  assert.doesNotMatch(client, /spawn\(|node:child_process|createServer\(/)
  assert.match(workspace, /method\.starts_with\("models_"\)/)
  assert.match(workspace, /join\("\/v1\/chat\/requests"\)/)
  assert.match(runtime, /Some\("chat_request"\)/)
  assert.match(supervisor, /host\/runtime\/target\/release\/hh-host-runtime/)
  assert.match(supervisor, /start\("Host Runtime", hostRuntimeEntry, hostArgs, hostEnv, true\)/)
  assert.match(chatHttp, /route == "\/v1\/chat\/requests"/)
  assert.match(chatHttp, /route == "\/v1\/models"/)
  assert.match(rootHttp, /\("GET", "\/v1\/conversations"\) => Route::ListConversations/)
  assert.match(rootHttp, /\("POST", "\/v1\/session\/send"\) => Route::Send/)
  assert.doesNotMatch(rootHttp, /openChatWorkspaceServer|createDesktopHost/)
  assert.ok(!existsSync(resolve(root,"host/runtime/package.json")))
  assert.ok(!existsSync(resolve(root,"host/runtime/tsconfig.json")))
  assert.deepEqual(readdirSync(resolve(root,"host/runtime/src")).filter(name=>/\.[cm]?[jt]sx?$/.test(name)),[])
})

test("Desktop JS build and dependency bootstrap never build retired TypeScript backends", () => {
  const script = read("host/desktop/scripts/build.mjs")
  const bootstrap = read("scripts/bootstrap-dependencies.mjs")
  assert.doesNotMatch(script, /npmBuild\([^\n]*["']\.\.\/\.\.\/backend["']/)
  assert.doesNotMatch(script, /npmBuild\([^\n]*host\/runtime/)
  assert.doesNotMatch(bootstrap, /["']host\/runtime["']/)
})