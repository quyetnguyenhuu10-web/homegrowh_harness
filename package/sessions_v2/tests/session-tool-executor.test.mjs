import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"

const [executorExecutable, sessionExecutable] = process.argv.slice(2)

test("original Session drives Execute across the Workspace-owned native execution process", {
  skip: !executorExecutable || !sessionExecutable,
  timeout: 45000,
}, async t => {
  const root = resolve(import.meta.dirname, "../../..")
  const require = createRequire(join(root, "host/desktop/package.json"))
  const { build } = require("esbuild")
  const bundle = await build({
    entryPoints: [join(root, "package/chat-workspace/src/backend/session_tool_executor.public.ts")],
    bundle: true, write: false, format: "esm", platform: "node", target: "node24",
  })
  const { createSessionToolExecutorOwner } = await import("data:text/javascript;base64,"
    + Buffer.from(bundle.outputFiles[0].contents).toString("base64"))
  const runtimePath = join(root, "configs", "runtimev2.toml")
  const runtime = await readFile(runtimePath, "utf8")
  const executable = /tool_runtime_executable\s*=\s*\{\s*path\s*=\s*'([^']+)'/.exec(runtime)?.[1]
  assert.ok(executable, "The actual installed Message Hub executable is required")
  const workspace = await mkdtemp(join(tmpdir(), "hh-split-native-execution-"))
  await writeFile(join(workspace, "missing-a.txt"), "REMOTE_NATIVE_TOOL_EXECUTION_FIXTURE\n")
  const definitions = JSON.parse(await readFile(join(root, "package/tools/src/tool_groups/standard.json"), "utf8"))
  const reports = []
  let releases = 0
  const owner = createSessionToolExecutorOwner({ executable, executorExecutable,
    resolvePolicy: async () => ({ policy: {
      workspace_path: workspace, runtime_path: runtimePath, network_access: "none",
      workspace_read_only: false, host_loopback: false, write_paths: [], filesystem_permissions: [],
      tool_definitions: definitions, tool_result_timeout_ms: 15000,
    }, release: async () => { releases++ } }), report: cause => reports.push(cause),
  })
  t.after(async () => {
    try { await owner.close() }
    finally { await rm(workspace, { recursive: true, force: true }) }
  })
  const route = await owner.prepare("fixture", "send", workspace)
  const child = spawn(sessionExecutable, [], { cwd: root, windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"], timeout: 30000,
    env: { ...process.env, HH_TEST_SESSION_TOOL_EXECUTOR_ENDPOINT: route.endpoint,
      HH_TEST_SESSION_TOOL_EXECUTOR_WORKSPACE: workspace },
  })
  const log = []
  child.stdout.on("data", chunk => log.push(String(chunk)))
  child.stderr.on("data", chunk => log.push(String(chunk)))
  const [code] = await once(child, "close")
  assert.equal(code, 0, log.join(""))
  assert.match(log.join(""), /EXECUTE_NATIVE_BATCH_PASS/)
  await owner.release("fixture", "send")
  assert.equal(releases, 1)
  assert.deepEqual(reports, [])
})
