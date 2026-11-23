import assert from "node:assert/strict"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { Worker } from "node:worker_threads"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { resolve } from "node:path"

const root = fileURLToPath(new URL("../..", import.meta.url))
const installed = resolve(root, "backend/dist")
const legacy = resolve(root, "plugins/chat-workspace/dist/backend")

test("Root and Workspace are independent packaged backend artifacts, not copied runtime bundles", () => {
  for (const name of [
    "runtime.mjs", "database_service.worker.mjs",
    "session_row_ram.worker.js", "terminal_delta.worker.js",
  ]) {
    assert.ok(existsSync(resolve(installed, name)), name)
    assert.equal(existsSync(resolve(legacy, name)), false,
      `Chat Workspace must not duplicate Root runtime/worker: ${name}`)
  }
  assert.ok(existsSync(resolve(installed, "main.mjs")))
  assert.equal(existsSync(resolve(legacy, "main.mjs")), false,
    "Workspace must not ship a second in-process Root entrypoint")
  assert.ok(existsSync(resolve(legacy, "workspace_service.mjs")))
  assert.ok(existsSync(resolve(legacy, "tool_dispatch_cli.mjs")))
  const rootBundle = readFileSync(resolve(installed, "runtime.mjs"), "utf8")
  const workspaceBundle = readFileSync(resolve(legacy, "workspace_service.mjs"), "utf8")
  assert.match(rootBundle, /async function openWorkspaceBackendRpc\(/)
  assert.match(rootBundle, /workspace_service\.mjs/)
  assert.match(workspaceBundle, /function createWorkspaceBackendService\(/)
  for (const item of ["openWorkspaceRepositoryStore", "createHostModels", "createWorkspacePermissionOwner"])
    assert.doesNotMatch(rootBundle, new RegExp(`function ${item}\\(`), item)
  assert.equal(existsSync(resolve(root, "package/chat-workspace/src/backend/config.ts")), false)
  assert.equal(existsSync(resolve(root, "package/chat-workspace/src/server.shared_leaf.ts")), false)
  assert.equal(existsSync(resolve(root, "package/chat-workspace/src/database_service.worker.ts")), false)
  assert.equal(existsSync(resolve(root, "package/chat-workspace/src/backend/session_row_ram.ts")), false)
  assert.equal(existsSync(resolve(root, "package/chat-workspace/src/runtime.public.ts")), false)
  assert.equal(existsSync(resolve(root, "package/chat-workspace/src/server.public.ts")), false)
  assert.equal(existsSync(resolve(root, "package/chat-workspace/src/backend/host.public.ts")), false)
  assert.ok(existsSync(resolve(root, "backend/src/backend/host.public.ts")))
})

test("Chat Workspace production code cannot import the Root Backend implementation", () => {
  const productionRoots = [
    "package/chat-workspace/src", "package/chat-workspace/internal",
    "package/chat-workspace/lib", "plugins/chat-workspace/src",
  ]
  const forbidden = /(?:from\s*|import\s*\(|require\s*\()\s*["'][^"']*(?:@hh\/chat-workspace-backend|(?:\.\.\/)+backend\/)/g
  const inspect = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (["dist", "node_modules", "build"].includes(entry.name)) continue
      const path = resolve(directory, entry.name)
      if (entry.isDirectory()) inspect(path)
      else if (/\.(?:[cm]?js|tsx?)$/.test(entry.name)) {
        const matches = [...readFileSync(path, "utf8").matchAll(forbidden)]
        assert.deepEqual(matches, [], `Root Backend import in Chat Workspace production: ${path}`)
      }
    }
  }
  for (const directory of productionRoots) inspect(resolve(root, directory))
})

test("canonical compiled runtime retains original ready/finalize/wire protocol and independent DB worker", async () => {
  const source = readFileSync(resolve(root, "backend/src/runtime.public.ts"), "utf8")
  assert.match(source, /type: "workspace_ready"/)
  assert.match(source, /HH_WORKSPACE_HOST_STDIN/)
  assert.match(source, /createLibraryRegistry/)
  const { createLibraryRegistry } = await import("../dist/runtime.mjs")
  const registry = createLibraryRegistry()
  try {
    const stats = registry.stats()
    assert.deepEqual(stats, {
      database: { active: 0, queued: 0 },
      stream: { active: 0, queued: 0 },
      control: { active: 0, queued: 0 },
    })
    const port = await registry.resolve("database.events")
    assert.equal(port.error, null)
    const unsupported = await port.value.invoke("__unregistered_operation__", {})
    assert.equal(unsupported.value, null)
    assert.equal(unsupported.error.type, "validation_error")
  } finally {
    registry.close()
  }
})

function message(worker, input) {
  return new Promise((resolveMessage, rejectMessage) => {
    const timeout = setTimeout(() => rejectMessage(new Error("Worker reply timeout")), 5000)
    const finish = callback => value => {
      clearTimeout(timeout)
      worker.off("message", reply)
      worker.off("error", fail)
      callback(value)
    }
    const reply = finish(resolveMessage)
    const fail = finish(rejectMessage)
    worker.once("message", reply)
    worker.once("error", fail)
    worker.postMessage(input)
  })
}

test("root row worker answers real native Worker message and preserves isolation", async () => {
  const worker = new Worker(new URL("../dist/session_row_ram.worker.js", import.meta.url))
  try {
    const initial = await message(worker, { id: 1, operation: "inspect", args: {} })
    assert.equal(initial.id, 1)
    assert.equal(initial.ok, true)
    assert.equal(initial.value.ownerCount, 0)
    const missing = await message(worker, { id: 2, operation: "get",
      args: { owner: "one", id: "nonexistent" } })
    assert.equal(missing.id, 2)
    assert.equal(missing.ok, true)
    assert.equal(missing.value, undefined)
    const one = await message(worker, { id: 3, operation: "begin",
      args: { owner: "one", sendId: "send1" } })
    assert.equal(one.ok, true)
    const after = await message(worker, { id: 4, operation: "inspect", args: {} })
    assert.equal(after.value.ownerCount, 1)
  } finally {
    await worker.terminate()
  }
})

test("canonical backend entry starts under plain Node and reports bootstrap failures as structured errors", () => {
  const env = { ...process.env }
  delete env.HH_DESKTOP_ROOT
  delete env.HH_CHAT_GATEWAY_OWNER_TOKEN
  delete env.ELECTRON_RUN_AS_NODE
  const result = spawnSync(process.execPath, [resolve(installed, "main.mjs")], {
    env,
    encoding: "utf8", timeout: 5000,
  })
  assert.equal(result.status, 1)
  const issue = JSON.parse(result.stderr.trim())
  assert.equal(issue.source, "desktop")
  assert.equal(issue.operation, "bootstrap")
  assert.match(issue.message, /Missing Chat Workspace root/)
  assert.deepEqual(Object.keys(issue).sort(), ["causes", "data", "message", "operation", "source", "type"])
  assert.doesNotMatch(result.stdout, /workspace_ready/)
})

test("temporary backend/UI/SQLite paging contract remains exactly aligned", async () => {
  // Both source owners temporarily retain literal values while a public
  // pure paging-constants package is pending. Fail loudly if one drifts.
  const backend = await import("../src/paging_limits.shared_leaf.ts")
  const ui = await import("../../package/chat-workspace/src/paging_limits.shared_leaf.ts")
  const pager = readFileSync(resolve(root,
    "package/conversation-history-pager/src/pager.public.ts"), "utf8")
  const persisted = /\bconst PAGE_SIZE = ([0-9]+)\b/.exec(pager)
  assert.ok(persisted, "SQLite history paging declares its page bound")
  assert.equal(backend.PAGE_SIZE, ui.PAGE_SIZE)
  assert.equal(backend.MAX_RENDER_ROWS, ui.MAX_RENDER_ROWS)
  assert.equal(backend.MAX_RENDER_ROWS, backend.PAGE_SIZE * 2)
  assert.equal(Number(persisted[1]), backend.PAGE_SIZE)
})
