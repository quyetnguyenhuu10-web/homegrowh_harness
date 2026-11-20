import { expect, test } from "bun:test"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { join, relative, resolve, sep } from "node:path"
import { normalize_error } from "@hh/error-contract"
import type { HHError } from "@hh/plugin"

import type { PreparedSessionConfig } from "../src/lib/session-config-api.js"
import { runSessionModel, type SessionEvent, type SessionRunControl } from "../src/package/host_chat.public.js"

const root = resolve(import.meta.dir, "../../../../..")
const enabled = process.platform === "win32" && process.env.HH_SESSION_RUNTIME_V2_INTEGRATION === "1"
const testVendorIdle = process.env.HH_SESSION_VENDOR_IDLE_INTEGRATION === "1"

function fixtureError(operation: string, message: string, data: unknown[] = []): HHError {
  return { source: "cli_v2_fixture", operation, type: "state_error", message, data, causes: [] }
}

async function until(ready: () => boolean | Promise<boolean>, phase: string): Promise<void> {
  const deadline = Date.now() + 20000
  while (!await ready()) {
    if (Date.now() >= deadline) throw fixtureError("wait", "Fixture phase did not complete", [{ phase, timeout_ms: 20000 }])
    await Bun.sleep(10)
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false
    throw normalize_error(error, { source: "cli_v2_fixture", operation: "stat", data: [{ path }] })
  }
}

async function credentialOperation(operation: "set" | "erase", signature: string): Promise<void> {
  const executable = join(root, "executable/homegrowth_harness.exe")
  try {
    const child = spawn(executable, ["--", "credential"], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] })
    let stdout = ""
    let stderr = ""
    const finished = new Promise<number | null>((done, reject) => {
      const failed = (error: unknown) => reject(normalize_error(error, {
        source: "cli_v2_fixture", operation: "credential", data: [{ api: "ChildProcess", operation }],
      }))
      child.once("error", failed)
      child.stdin.once("error", failed)
      child.stdout.once("error", failed)
      child.stderr.once("error", failed)
      child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString() })
      child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString() })
      child.once("close", done)
    })
    child.stdin.end(JSON.stringify({ operation, signature, ...(operation === "set" ? { value: "local-fixture-key" } : {}) }))
    expect(await finished, stderr).toBe(0)
    expect(JSON.parse(stdout)).toMatchObject({ value: true, error: { type: "success" } })
  } catch (error) {
    throw normalize_error(error, { source: "cli_v2_fixture", operation: "credential", data: [{ operation, executable }] })
  }
}

async function cleanupStep(errors: HHError[], operation: string, action: () => unknown): Promise<void> {
  try { await action() }
  catch (error) { errors.push(normalize_error(error, { source: "cli_v2_fixture", operation })) }
}

async function removeFixture(directory: string): Promise<void> {
  const ownedPath = relative(join(root, "build"), resolve(directory))
  if (ownedPath.startsWith(".." + sep) || ownedPath.includes(sep) || !ownedPath.startsWith("tool-cancel-v2-"))
    throw fixtureError("cleanup", "Unexpected fixture cleanup target", [{ directory }])
  await rm(directory, { recursive: true, force: true })
}

test.skipIf(!enabled)("real CLI V2 worker completes Shell tools, cancels an active tool and accepts the next Send", async () => {
  const directory = await mkdtemp(join(root, "build/tool-cancel-v2-")).catch((error: unknown) => {
    throw normalize_error(error, { source: "cli_v2_fixture", operation: "create_fixture" })
  })
  const signature = `hh-test/tool-cancel-v2/${randomUUID()}`
  const events: SessionEvent[] = []
  const requestBodies: unknown[] = []
  const failures: unknown[] = []
  const cleanupErrors: HHError[] = []
  let testFailure: HHError | undefined
  let nextMode: string | null = null
  let control: SessionRunControl | undefined
  let activeRun: Promise<void> | undefined
  let activeRunFinished = true
  let credentialStored = false

  // Only provider responses are fixtures. The Host worker, plugin, IPC,
  // Session, tool_runtime, Shell and native filesystem sandbox are real.
  const server = createServer((request, response) => {
    let body = ""
    request.on("data", (chunk: Buffer) => { body += chunk.toString() })
    request.on("error", (error) => {
      failures.push(normalize_error(error, { source: "cli_v2_fixture", operation: "http_request" }))
      response.destroy()
    })
    response.on("error", (error) => {
      failures.push(normalize_error(error, { source: "cli_v2_fixture", operation: "http_response" }))
    })
    request.on("end", () => {
      try {
        requestBodies.push(JSON.parse(body))
        response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
        const mode = nextMode
        nextMode = null
        if (mode === "vendor-idle") {
          // Keep HTTP open without any SSE event, just like a stalled vendor.
          response.flushHeaders()
          return
        }
        const delta = mode === null ? { content: "fixture finished" } : { tool_calls: [{
          index: 0, id: `shell-${mode}`, type: "function",
          function: { name: "Shell", arguments: JSON.stringify({
            command: `node probe.cjs ${mode}`, shell: "cmd", description: "Native tool cancellation fixture",
          }) },
        }] }
        response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`)
        response.write(`data: ${JSON.stringify({
          choices: [{ index: 0, delta: {}, finish_reason: mode === null ? "stop" : "tool_calls" }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        })}\n\n`)
        response.end("data: [DONE]\n\n")
      } catch (error) {
        failures.push(normalize_error(error, { source: "cli_v2_fixture", operation: "provider_response" }))
        response.destroy()
      }
    })
  })

  try {
    // The native Session V2 lease reads repo.json under the same exclusive
    // lock as production; a test workspace must supply this authoritative
    // access document before the first Send.
    await writeFile(join(directory, "repo.json"), `${JSON.stringify({
      conversation_id: "tool-cancel-v2-fixture",
      repository: { path: directory, access: "none",
        filesystem_access: "read_write", network_access: "none" },
    }, null, 2)}\n`)
    await writeFile(join(directory, "probe.cjs"), `
const fs = require('node:fs');
const mode = process.argv[2];
fs.writeFileSync(mode + '-started.txt', 'started');
const finish = () => {
  fs.writeFileSync(mode + '-done.txt', 'done');
  process.stdout.write('NATIVE_TOOL_DONE_' + mode + '\\n');
};
if (mode === 'cancel') setTimeout(finish, 5000);
else { for (let index = 0; index < 64; index++) process.stdout.write('x'.repeat(2048)); finish(); }
`)
    const definitions = JSON.parse(await readFile(join(root, "package/tools/src/tool_groups/standard.json"), "utf8")) as {
      function: { name: string }
    }[]
    await credentialOperation("set", signature)
    credentialStored = true
    await new Promise<void>((done, reject) => {
      server.once("error", (error) => reject(normalize_error(error, {
        source: "cli_v2_fixture", operation: "listen", data: [{ api: "http.Server.listen" }],
      })))
      server.listen(0, "127.0.0.1", done)
    })
    const address = server.address()
    if (address === null || typeof address === "string") throw fixtureError("listen", "Missing fixture HTTP address")
    const config: PreparedSessionConfig = {
      repo_json_path: join(directory, "repo.json"),
      model: { id: "fixture", url: `http://127.0.0.1:${address.port}/v1/chat/completions`, credential_signature: signature },
      protocol: { registry_path: join(root, "configs/model_protocol.json") },
      conversation: {
        history: [], current: { messages: [{ role: "user", content: "local fixture" }] }, compaction_prompt: "",
        terminal_owner_id: "tool-cancel-v2-" + signature.split("/").at(-1),
        conversation_db_path: join(directory, "tool-cancel-v2-" + signature.split("/").at(-1)),
      },
      tools: { definitions: definitions.filter((item) => item.function.name === "Shell"), result_timeout_ms: -1 },
      context: { limit_tokens: 1000000, compact_threshold_tokens: 1000000 },
      runtime: { workspace_path: directory, runtime_path: join(root, "configs/runtimev2.toml"), session_timeout_ms: -1 },
    }
    const run = (mode: string, expectedError = false) => {
      nextMode = mode
      control = undefined
      activeRunFinished = false
      activeRun = runSessionModel(config, { push(...items) { events.push(...items); return items.length } },
        (value) => { control = value }).finally(() => { activeRunFinished = true })
      // Observe errors immediately while waiting for a tool's marker.
      void activeRun.catch((error: unknown) => { if (!expectedError) failures.push(error) })
      return activeRun
    }

    for (let attempt = 0; attempt < 5; attempt++) {
      const mode = `normal-${attempt}`
      await run(mode)
      expect(await exists(join(directory, mode + "-done.txt"))).toBe(true)
      expect(events.some((event) => event.type === "tool_result"
        && JSON.stringify(event.data).includes("NATIVE_TOOL_DONE_" + mode))).toBe(true)
    }
    console.log("SESSION_V2_HOST_TOOL_SENDS=PASS", 5)

    const cancellationRun = run("cancel")
    await until(async () => failures.length > 0 || await exists(join(directory, "cancel-started.txt")), "Shell started")
    expect(failures).toEqual([])
    expect(activeRunFinished).toBe(false)
    expect(await exists(join(directory, "cancel-done.txt"))).toBe(false)
    if (control === undefined) throw fixtureError("cancel", "Host did not expose Session cancellation")
    const started = performance.now()
    await control.cancel()
    await cancellationRun
    const elapsed = performance.now() - started
    expect(elapsed).toBeLessThan(3000)
    expect(events.some((event) => event.type === "cancel_finished")).toBe(true)
    console.log("SESSION_V2_HOST_CANCEL_ACTIVE_TOOL=PASS", Math.round(elapsed))

    await run("after-cancel")
    expect(await exists(join(directory, "after-cancel-done.txt"))).toBe(true)
    expect(events.some((event) => event.type === "tool_result"
      && JSON.stringify(event.data).includes("NATIVE_TOOL_DONE_after-cancel"))).toBe(true)
    expect(failures).toEqual([])
    expect(requestBodies.length).toBe(13)
    console.log("SESSION_V2_HOST_TOOL_AFTER_CANCEL=PASS")
    if (testVendorIdle) {
      const previousRequests = requestBodies.length
      const idleStarted = performance.now()
      const idleRun = run("vendor-idle", true)
      await until(() => requestBodies.length > previousRequests, "Silent vendor request")
      console.log("SESSION_V2_HOST_VENDOR_IDLE_STARTED")
      await expect(idleRun).rejects.toMatchObject({
        source: "host_cli", operation: "wait_vendor_event", type: "timeout",
        data: [{ timeout_ms: 300000, vendor_event_count: 0, last_vendor_event: null }],
      })
      const idleElapsed = performance.now() - idleStarted
      expect(idleElapsed).toBeGreaterThanOrEqual(299000)
      expect(idleElapsed).toBeLessThan(315000)
      console.log("SESSION_V2_HOST_VENDOR_IDLE_TIMEOUT=PASS", Math.round(idleElapsed))
      await run("after-vendor-idle")
      expect(await exists(join(directory, "after-vendor-idle-done.txt"))).toBe(true)
      expect(failures).toEqual([])
      console.log("SESSION_V2_HOST_SEND_AFTER_VENDOR_TIMEOUT=PASS")
    }
  } catch (error) {
    testFailure = normalize_error(error, { source: "cli_v2_fixture", operation: "tool_cancel_v2" })
  } finally {
    await cleanupStep(cleanupErrors, "close_http_connections", () => server.closeAllConnections())
    if (server.listening) await cleanupStep(cleanupErrors, "close_http", () => new Promise<void>((done, reject) => {
      server.close((error) => {
        if (error) reject(error)
        else done()
      })
    }))
    if (!activeRunFinished && control !== undefined && activeRun !== undefined) {
      // Cancel is cooperative. No test calls TerminalKill or kills a process.
      const pendingControl = control
      const pendingRun = activeRun
      await cleanupStep(cleanupErrors, "cancel_fixture", () => pendingControl.cancel())
      await cleanupStep(cleanupErrors, "finish_fixture", () => pendingRun)
    }
    if (credentialStored) await cleanupStep(cleanupErrors, "erase_credential", () => credentialOperation("erase", signature))
    // The cancelled finite fixture exits by itself; wait before removing its cwd.
    await cleanupStep(cleanupErrors, "remove_fixture", async () => {
      if (await exists(join(directory, "cancel-started.txt"))) {
        await until(() => exists(join(directory, "cancel-done.txt")), "Cancelled child natural exit")
        await Bun.sleep(100)
      }
      await removeFixture(directory)
    })
  }
  if (testFailure !== undefined && cleanupErrors.length === 0) throw testFailure
  if (cleanupErrors.length > 0) throw {
    source: "cli_v2_fixture", operation: "tool_cancel_v2", type: "dependency_error",
    message: "Fixture cleanup encountered failures", data: [],
    causes: testFailure === undefined ? cleanupErrors : [testFailure, ...cleanupErrors],
  } satisfies HHError
}, testVendorIdle ? 360000 : 90000)
