// BACKEND-001 A04: physical Chat-only owner defaults, unavailable Root.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { cp, copyFile, mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { test } from "node:test"

const hash = async path => createHash("sha256").update(await readFile(path)).digest("hex")
function required(key) {
  assert.ok(process.env[key], "Explicit fixture locator required: " + key)
  return resolve(process.env[key])
}

test("Chat owner starts with its shipped defaults and reports an unavailable Root", { timeout: 60000 }, async () => {
  const chatBinary = required("HH_CHAT_EXECUTABLE")
  const nativeBinary = required("HH_NATIVE_EXECUTABLE")
  const ownerInstall = required("HH_BACKEND_CHAT_INSTALL_FIXTURE")
  const originalHashes = await Promise.all([chatBinary, nativeBinary].map(hash))
  const base = await mkdtemp(join(tmpdir(), "hh-chat-owner-"))
  let child, exit
  try {
    const installation = join(base, "chat"), cwd = join(base, "empty-cwd")
    const repository = join(base, "empty-repository"), home = join(base, "home"), temp = join(base, "temp")
    await Promise.all([cwd, repository, home, temp].map(path => mkdir(path)))
    await cp(ownerInstall, installation, { recursive: true })
    await mkdir(join(installation, "bin"))
    await mkdir(join(installation, "native"))
    const exe = process.platform === "win32" ? ".exe" : ""
    const binary = join(installation, "bin", "hh-chat-backend" + exe)
    const native = join(installation, "native", "homegrowth_harness" + exe)
    await copyFile(chatBinary, binary)
    await copyFile(nativeBinary, native)
    assert.deepEqual(await Promise.all([binary, native].map(hash)), originalHashes)
    const probe = createServer()
    await new Promise((ok, fail) => {
      probe.once("error", fail)
      probe.listen(0, "127.0.0.1", ok)
    })
    const rootOrigin = "http://127.0.0.1:" + probe.address().port
    await new Promise((ok, fail) => probe.close(error => error ? fail(error) : ok()))
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
      ["PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT"].includes(k.toUpperCase())))
    Object.assign(env, { HH_CHAT_APP_ROOT: installation, HH_CHAT_INITIAL_REPOSITORY: repository,
      HH_ROOT_API_TOKEN: randomBytes(32).toString("hex"), HOME: home, USERPROFILE: home,
      APPDATA: home, LOCALAPPDATA: home, TEMP: temp, TMP: temp })
    child = spawn(binary, ["--root-url", rootOrigin], {
      cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
    })
    let stderr = ""
    child.stderr.on("data", chunk => { stderr += chunk })
    child.stdin.on("error", () => {})
    exit = new Promise(done => {
      child.once("error", error => done({ error: error.message }))
      child.once("close", (code, signal) => done({ code, signal }))
    })
    const lines = createInterface({ input: child.stdout })
    const origin = await new Promise((done, fail) => {
      const timer = setTimeout(() => fail(Error("No Chat ready receipt: " + stderr)), 30000)
      lines.on("line", line => {
        let frame
        try { frame = JSON.parse(line) } catch { return }
        if (frame.type === "chat_control_ready") {
          clearTimeout(timer)
          done(frame.url)
        }
      })
      void exit.then(result => {
        clearTimeout(timer)
        fail(Error("Chat exited before ready: " + JSON.stringify(result) + stderr))
      })
    })
    console.log(JSON.stringify({ pid: child.pid, origin, rootOrigin, installation, cwd, binarySha256: originalHashes[0] }))
    const rpc = async (method, fields = {}, path = "/v1/chat/requests") => {
      const response = await fetch(new URL(path, origin), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request: { method, ...fields } }), signal: AbortSignal.timeout(10000),
      })
      return response.json()
    }
    const prefs = await rpc("get_ui_preferences")
    assert.equal(prefs.error, null, JSON.stringify(prefs))
    assert.ok(prefs.value && typeof prefs.value === "object")
    // Model two independent WebContentsViews using the actual Rust SSE route.
    // Change only the user bubble color in this disposable installation.
    const abort = new AbortController()
    try {
      const streams = await Promise.all([0, 1].map(() => fetch(new URL("/chat/events", origin), {
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10000)]),
      })))
      const readers = streams.map(response => {
        assert.equal(response.status, 200)
        assert.match(response.headers.get("content-type"), /text\/event-stream/)
        return response.body.pipeThrough(new TextDecoderStream()).getReader()
      })
      const changed = { ...prefs.value, userBubbleColor: prefs.value.userBubbleColor === "#13579B" ? "#2468AC" : "#13579B" }
      const saved = await rpc("set_ui_preferences", { preferences: changed }, "/chat/api")
      assert.equal(saved.error, null, JSON.stringify(saved))
      assert.deepEqual(saved.value, changed)
      for (const reader of readers) {
        let pending = ""
        let event
        while (!event) {
          const chunk = await reader.read()
          assert.equal(chunk.done, false, "SSE closed before preference update")
          pending += chunk.value
          let end
          while ((end = pending.indexOf("\n\n")) !== -1) {
            const frame = pending.slice(0, end)
            pending = pending.slice(end + 2)
            if (!frame.startsWith("data: ")) continue
            const candidate = JSON.parse(frame.slice(6))
            if (candidate.type === "ui_preferences_changed") { event = candidate; break }
          }
        }
        assert.equal(event.webKeywordColor, saved.value.webKeywordColor ?? "")
        assert.deepEqual(event.preferences, saved.value, "Each renderer needs the complete persisted preference snapshot")
      }
      assert.deepEqual((await rpc("get_ui_preferences", {}, "/chat/api")).value, saved.value)
    } finally { abort.abort() }
    const bootstrap = await rpc("bootstrap")
    assert.equal(bootstrap.value, null)
    assert.equal(bootstrap.error.source, "chat")
    assert.equal(bootstrap.error.operation, "/v1/conversations")
    assert.equal(bootstrap.error.type, "system_error")
    assert.ok(bootstrap.error.data.some(value => value.kind === "ConnectionRefused"), JSON.stringify(bootstrap))
    child.stdin.end()
    assert.equal((await exit).code, 0, stderr)
    assert.deepEqual(await readdir(cwd), [])
    assert.deepEqual(await readdir(repository), [])
    assert.deepEqual(await Promise.all([binary, native].map(hash)), originalHashes)
    assert.deepEqual(await Promise.all([chatBinary, nativeBinary].map(hash)), originalHashes)
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill()
      await exit
    }
    await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
