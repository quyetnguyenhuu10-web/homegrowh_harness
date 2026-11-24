// BACKEND-001 A03: physical Root-only owner defaults, no Chat or supervisor.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes, createHash } from "node:crypto"
import { cp, copyFile, mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { test } from "node:test"

const hash = async path => createHash("sha256").update(await readFile(path)).digest("hex")
function required(key) {
  assert.ok(process.env[key], "Explicit fixture locator required: " + key)
  return resolve(process.env[key])
}

test("Root owner starts from its own shipped default configs and fresh storage", { timeout: 60000 }, async () => {
  const rootBinary = required("HH_ROOT_EXECUTABLE")
  const nativeBinary = required("HH_NATIVE_EXECUTABLE")
  const ownerConfigs = required("HH_BACKEND_ROOT_CONFIG_FIXTURE")
  const originalHashes = await Promise.all([rootBinary, nativeBinary].map(hash))
  const base = await mkdtemp(join(tmpdir(), "hh-root-owner-"))
  let child, exit
  try {
    const installation = join(base, "root"), cwd = join(base, "empty-cwd")
    const home = join(base, "home"), temp = join(base, "temp")
    const bin = join(installation, "bin")
    await Promise.all([cwd, home, temp, bin].map(path => mkdir(path, { recursive: true })))
    const exe = process.platform === "win32" ? ".exe" : ""
    const binary = join(bin, "hh-root-transport-g4" + exe)
    const native = join(bin, "homegrowth_harness" + exe)
    await cp(ownerConfigs, join(installation, "configs"), { recursive: true })
    await copyFile(rootBinary, binary)
    await copyFile(nativeBinary, native)
    assert.deepEqual(await Promise.all([binary, native].map(hash)), originalHashes)
    const token = randomBytes(32).toString("hex")
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
      ["PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT"].includes(k.toUpperCase())))
    Object.assign(env, { HH_ROOT_API_TOKEN: token, HOME: home, USERPROFILE: home,
      APPDATA: home, LOCALAPPDATA: home, TEMP: temp, TMP: temp })
    child = spawn(binary, ["--installation", installation, "--host", "127.0.0.1", "--port", "0",
      "--supervised", "true"], { cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] })
    let stderr = ""
    child.stderr.on("data", chunk => { stderr += chunk })
    child.stdin.on("error", () => {})
    exit = new Promise(done => {
      child.once("error", error => done({ error: error.message }))
      child.once("close", (code, signal) => done({ code, signal }))
    })
    const lines = createInterface({ input: child.stdout })
    const origin = await new Promise((done, fail) => {
      const timer = setTimeout(() => fail(Error("No Root ready receipt: " + stderr)), 30000)
      lines.on("line", line => {
        let frame
        try { frame = JSON.parse(line) } catch { return }
        if (frame.type === "root_control_ready") {
          clearTimeout(timer)
          done(frame.url)
        }
      })
      void exit.then(result => {
        clearTimeout(timer)
        fail(Error("Root exited before ready: " + JSON.stringify(result) + stderr))
      })
    })
    console.log(JSON.stringify({ pid: child.pid, origin, installation, cwd, binarySha256: originalHashes[0] }))
    const request = async (path, body, auth = true) => {
      const response = await fetch(new URL(path, origin), {
        method: body === undefined ? "GET" : "POST",
        headers: { ...(auth ? { Authorization: "Bearer " + token } : {}),
          ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
      })
      const packet = await response.json()
      if (auth) {
        assert.equal(response.status, 200, JSON.stringify(packet))
        assert.equal(packet.error, null, JSON.stringify(packet))
      }
      return { status: response.status, value: packet.value }
    }
    assert.equal((await request("/v1/conversations", undefined, false)).status, 401)
    assert.deepEqual((await request("/v1/conversations")).value, [])
    const id = "root-owner-defaults"
    assert.equal((await request("/v1/conversations", { id })).value.id, id)
    assert.deepEqual((await request("/v1/conversation/history", { conversationId: id })).value, { events: [], fragments: [] })
    const sse = await fetch(new URL("/session-events", origin), {
      headers: { Authorization: "Bearer " + token }, signal: AbortSignal.timeout(10000),
    })
    assert.equal(sse.status, 200)
    assert.match(sse.headers.get("content-type"), /text\/event-stream/)
    await sse.body.cancel()
    child.stdin.end()
    assert.equal((await exit).code, 0, stderr)
    assert.deepEqual(await readdir(cwd), [])
    assert.ok((await readdir(join(installation, "data"))).includes("catalog.sqlite"))
    assert.deepEqual(await Promise.all([binary, native].map(hash)), originalHashes)
    assert.deepEqual(await Promise.all([rootBinary, nativeBinary].map(hash)), originalHashes)
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill()
      await exit
    }
    await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
