import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { Worker } from "node:worker_threads"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { resolve } from "node:path"

const root = fileURLToPath(new URL("../..", import.meta.url))
const installed = resolve(root, "backend/dist")
const legacy = resolve(root, "plugins/chat-workspace/dist/backend")
const digest = path => createHash("sha256").update(readFileSync(path)).digest("hex")

test("one canonical backend bundle and compatibility compiled workers stay byte-identical", () => {
  for (const name of [
    "runtime.mjs", "database_service.worker.mjs",
    "session_row_ram.worker.js", "terminal_delta.worker.js",
  ]) {
    assert.ok(existsSync(resolve(installed, name)), name)
    assert.ok(existsSync(resolve(legacy, name)), name)
    assert.equal(digest(resolve(installed, name)), digest(resolve(legacy, name)), name)
  }
  assert.ok(existsSync(resolve(installed, "main.mjs")))
  assert.equal(existsSync(resolve(root, "package/chat-workspace/src/backend/config.ts")), false)
  assert.equal(existsSync(resolve(root, "package/chat-workspace/src/server.shared_leaf.ts")), false)
  assert.equal(existsSync(resolve(root, "package/chat-workspace/src/database_service.worker.ts")), false)
  assert.equal(existsSync(resolve(root, "package/chat-workspace/src/backend/session_row_ram.ts")), false)
  assert.match(readFileSync(resolve(root, "package/chat-workspace/src/backend/host.public.ts"), "utf8"),
    /@hh\/chat-workspace-backend\/host/)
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

test("canonical Electron-only guard refuses plain Node without spawning any Session", () => {
  const result = spawnSync(process.execPath, [resolve(installed, "main.mjs")], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    encoding: "utf8", timeout: 5000,
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Chat Workspace requires the Electron Node runtime/)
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
