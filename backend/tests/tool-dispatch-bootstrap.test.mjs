import assert from "node:assert/strict"
import { readFile, readdir } from "node:fs/promises"
import { test } from "node:test"

const rootRuntimeUrl = new URL("../dist/runtime.mjs", import.meta.url)
const workspaceServiceUrl = new URL("../../plugins/chat-workspace/dist/backend/workspace_service.mjs", import.meta.url)

const sixFields = ["source", "operation", "type", "message", "data", "causes"]

function functionBody(source, start, end) {
  const begin = source.indexOf(start)
  assert.notEqual(begin, -1, `Missing bundled function ${start}`)
  const finish = source.indexOf(end, begin + start.length)
  assert.ok(finish > begin, `Missing bundled boundary ${end}`)
  return source.slice(begin, finish)
}

test("Root wrapper composes a private Workspace RPC child, not an in-process model/permission owner", async () => {
  const root = await import(rootRuntimeUrl)
  assert.equal(typeof root.runChatWorkspace, "function")
  assert.equal(root.runChatWorkspace.length, 2)
  const wrapper = root.runChatWorkspace.toString()
  assert.match(wrapper, /async function runChatWorkspace2\(_auxiliaryRoutes, _dispatcherHook\)/)
  assert.match(wrapper, /return runChatWorkspace\(\s*createDesktopHost2,/)
  assert.match(wrapper, /createWorkspaceFontProxy\(\(operation, payload\) => requireWorkspace\(\)\.call\(operation, payload\)\)/)
  assert.doesNotMatch(wrapper, /requireWorkspace\(\)\.call\("executor\.start"/)
  assert.doesNotMatch(wrapper, /requireWorkspace\(\)\.call\("executor\.close"/)
  assert.match(wrapper, /await workspaceRpc\.close\(\)/)
  const source = await readFile(rootRuntimeUrl, "utf8")
  for (const forbidden of [
    "function createHostModels(", "function openWorkspaceRepositoryStore(",
    "function createWorkspacePermissionOwner(", "function createWorkspaceToolPolicyOwner(",
    "function runWorkspaceToolDispatchService(", "function createSessionToolExecutorOwner(",
  ]) assert.ok(!source.includes(forbidden), `Root bundle unexpectedly embeds Workspace policy: ${forbidden}`)
  assert.ok(source.includes("function createWorkspaceHttpRpc("),
    "Root must use its private Workspace HTTP RPC transport")
  assert.ok(!source.includes("function createWorkspaceBackendService("),
    "Root must not embed the independently started Chat Workspace service")
  assert.ok(source.includes('name === "readonly_folder_changed"')
    && source.includes('name === "readonly_folder_selection"'),
  "Root must forward Chat-owned read-only directory events without inspecting permissions")
  assert.match(source, /"workspace_error"/,
    "Root must forward original six-field failures from the independent Workspace service")
  const rootHost = functionBody(source, "async function createDesktopHost2(", "async function runChatWorkspace2(")
  const start = rootHost.indexOf("bootstrap = { initialConversationId: config.conversationId }")
  const end = rootHost.indexOf("await workspaceRpc.bootstrapRoot", start)
  assert.ok(start >= 0 && end > start, "Root must build the Workspace bootstrap before transport")
  const setup = rootHost.slice(start, end)
  assert.match(setup, /bootstrap = \{ initialConversationId: config\.conversationId \}/)
  assert.doesNotMatch(setup, /bootstrap\s*=\s*\{[^}]*\b(?:root|databaseRoot|workspaceRoot|runtimePath|nativeExecutable|protocolPath|protocols|initialRepositoryPath)\b/)
  assert.match(rootHost, /databaseInvoke: \(name, input, conversationId\) => \{/)
  assert.match(rootHost, /(?:const|let) owner = rootOwners\.get\(conversationId\)/)
  assert.match(rootHost, /directory: owner\.directory/)
  assert.match(rootHost, /file: owner\.databaseFile,\s*protocol_registry_path: config\.protocolPath/)
})

test("Workspace packages the native execution owner and preserves private startup and release", async () => {
  const workspace = await readFile(workspaceServiceUrl, "utf8")
  for (const marker of ["createWorkspaceBackendService", "openWorkspaceRepositoryStore", "createHostModels",
    "createWorkspaceToolPolicyOwner", "createSessionToolExecutorOwner", "session_tool_executor_v2",
    "executor.send", "permission.request", "send_finished"])
    assert.ok(workspace.includes(marker), marker)
  assert.equal(workspace.includes('callRoot("root.session.wait"'), false,
    "Chat may release a Send only from Root's authoritative SSE terminal marker")
  // Preparation/release are Chat-owned, not exposed as Root-owned RPCs.
  assert.match(workspace, /dispatcher\.prepare\(/)
  assert.match(workspace, /dispatcher\.release\(/)
  assert.doesNotMatch(workspace, /op === "executor\.prepare"|op === "executor\.release"/)
  // The desktop-protocol validator can contain the method name
  // `tool_dispatch_next` without embedding a competing dispatcher service.
  assert.doesNotMatch(workspace, /function runWorkspaceToolDispatchService\(/)
  const files = await readdir(new URL(".", workspaceServiceUrl))
  assert.equal(files.some(name => /^tool_dispatch_(owner|cli)\.mjs/.test(name)), false)
})

test("Root binds a random loopback port and passes its exact readiness URL to the Workspace owner", async () => {
  const bundle = await readFile(rootRuntimeUrl, "utf8")
  {
    const server = functionBody(bundle, "async function openChatWorkspaceServer2(", "async function runChatWorkspace(")
    assert.match(server, /base = `\/\$\{randomBytes\(24\)\.toString\("hex"\)\}\/`/,
      "Root bearer path must be random")
    assert.match(server, /server\.listen\(lan \? remotePort : 0, lan \? "0\.0\.0\.0" : "127\.0\.0\.1", done\)/,
      "Root local port must be OS-assigned, not fixed")
    assert.match(server, /url: `http:\/\/127\.0\.0\.1:\$\{address\.port\}\$\{base\}index\.html`/)

    const lifecycle = functionBody(bundle, "async function runChatWorkspace(", "function createLibraryRegistry(")
    const bound = lifecycle.indexOf("server = await openChatWorkspaceServer(")
    const ready = lifecycle.indexOf('type: "workspace_ready"')
    assert.ok(bound >= 0 && ready > bound, "Root must bind HTTP before readiness")
    assert.match(bundle, /void 0,\s*workspaceRpc\s*\)/,
      "Chat independently owns its native executor startup; Root cannot start it")
    assert.match(lifecycle, /type: "workspace_ready",\s*url: server\.url/)
    assert.match(lifecycle, /\(\) => toolDispatchOwner\?\.close\(\)/, "The execution owner still closes with Root")
  }
})

test("compiled Root runtime preserves the six-field bootstrap error without launching a native process", async () => {
  const { runChatWorkspace } = await import(rootRuntimeUrl)
  const previousRoot = process.env.HH_DESKTOP_ROOT
  const previousToken = process.env.HH_CHAT_GATEWAY_OWNER_TOKEN
  try {
    delete process.env.HH_DESKTOP_ROOT
    delete process.env.HH_CHAT_GATEWAY_OWNER_TOKEN
    await assert.rejects(runChatWorkspace(undefined, () => {
      throw Error("Dispatcher must not start before valid Root config")
    }), issue => {
      assert.deepEqual(Object.keys(issue).sort(), sixFields.slice().sort())
      assert.equal(issue.operation, "bootstrap")
      assert.equal(typeof issue.source, "string")
      assert.equal(typeof issue.type, "string")
      assert.match(issue.message, /Missing Chat Workspace root/)
      assert.deepEqual(issue.data, [])
      assert.deepEqual(issue.causes, [])
      return true
    })
  } finally {
    if (previousRoot === undefined) delete process.env.HH_DESKTOP_ROOT
    else process.env.HH_DESKTOP_ROOT = previousRoot
    if (previousToken === undefined) delete process.env.HH_CHAT_GATEWAY_OWNER_TOKEN
    else process.env.HH_CHAT_GATEWAY_OWNER_TOKEN = previousToken
  }
})
