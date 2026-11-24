import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"

const repo = fileURLToPath(new URL("../..", import.meta.url))

// Explicitly opt in: this exercises the built Rust EXE, not the TS service.
test("Rust launcher serves authenticated HTTP and drains on supervisor EOF", {
  skip: process.env.HH_TEST_RUST_LAUNCHER !== "1",
  timeout: 30000,
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-rust-launcher-"))
  const token = randomBytes(32).toString("hex")
  const env = { ...process.env, HH_ROOT_INSTALLATION: repo, HH_ROOT_DATABASE: directory,
    HH_ROOT_API_HOST: "127.0.0.1", HH_ROOT_API_PORT: "0", HH_ROOT_API_TOKEN: token }
  delete env.HH_ROOT_TLS_CERT
  delete env.HH_ROOT_TLS_KEY
  delete env.HH_ROOT_PROTOCOL_PATH
  const child = spawn(process.execPath, [join(repo, "backend/scripts/start-rust.mjs")], {
    cwd: repo, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
  })
  let stdout = "", stderr = ""
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  child.stdout.on("data", data => { stdout += data })
  child.stderr.on("data", data => { stderr += data })
  child.stdin.on("error", () => {})
  const exited = new Promise(resolve => {
    child.once("exit", (code, signal) => resolve({ code, signal }))
    child.once("error", error => resolve({ error }))
  })
  let stopped = false
  try {
    let base
    const deadline = Date.now() + 15000
    while (Date.now() < deadline && !base) {
      const match = /G4 Root listener at (127\.0\.0\.1:\d+) .*Native Send: composed/.exec(stdout)
      if (match) { base = "http://" + match[1]; break }
      assert.equal(child.exitCode, null, stderr)
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    assert.ok(base, stdout + stderr)
    const auth = { Authorization: "Bearer " + token }
    const get = path => fetch(base + path, { headers: auth, signal: AbortSignal.timeout(5000) })
    const post = (path, value) => fetch(base + path, { method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify(value), signal: AbortSignal.timeout(5000) })
    const denied = await fetch(base + "/v1/conversations")
    assert.equal(denied.status, 401)
    await denied.text()
    assert.deepEqual(await (await get("/v1/conversations")).json(), { value: [], error: null })
    const created = await (await post("/v1/conversations", { id: "rust-launcher" })).json()
    assert.equal(created.value.id, "rust-launcher")
    assert.equal(created.error, null)
    assert.deepEqual(await (await post("/v1/conversation/history", {
      conversationId: "rust-launcher",
    })).json(), { value: { events: [], fragments: [] }, error: null })
    const stream = await get("/session-events")
    assert.equal(stream.status, 200)
    assert.match(stream.headers.get("content-type"), /^text\/event-stream\b/)
    await stream.body.cancel()
    child.stdin.end()
    const result = await Promise.race([exited, new Promise(resolve => setTimeout(() => resolve(null), 10000).unref())])
    assert.deepEqual(result, { code: 0, signal: null }, stderr)
    stopped = true
  } finally {
    if (!stopped) {
      child.stdin.end()
      await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 2000).unref())])
      // Only this test's supervised launcher, never an existing Root process.
      if (child.exitCode === null && child.signalCode === null) child.kill()
    }
    await rm(directory, { recursive: true, force: true })
  }
})
