import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { test } from "node:test"

const repository = resolve(import.meta.dirname, "../..")

async function availablePort() {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", resolve)
  })
  const port = server.address().port
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return port
}

test("standalone Root process serves HTTP without starting Chat Workspace", {
  timeout: 15000,
}, async () => {
  const databaseRoot = await mkdtemp(join(tmpdir(), "hh-root-chatless-process-"))
  const port = await availablePort()
  const token = randomBytes(32).toString("hex")
  const child = spawn(process.execPath, [resolve(repository, "backend/scripts/start.mjs")], {
    cwd: repository,
    env: { ...process.env, HH_ROOT_INSTALLATION: repository,
      HH_ROOT_DATABASE: databaseRoot, HH_ROOT_API_HOST: "127.0.0.1",
      HH_ROOT_API_PORT: String(port), HH_ROOT_API_TOKEN: token },
    windowsHide: true,
    stdio: ["pipe", "ignore", "pipe"],
  })
  let stderr = ""
  child.stderr.on("data", data => { stderr = (stderr + data.toString()).slice(-4096) })
  const url = `http://127.0.0.1:${port}/v1/conversations`
  try {
    let served = false
    const deadline = Date.now() + 10000
    while (Date.now() < deadline && child.exitCode === null) {
      try {
        const response = await fetch(url, { headers: { Authorization: "Bearer " + token },
          signal: AbortSignal.timeout(1000) })
        assert.equal(response.status, 200, stderr)
        assert.deepEqual(await response.json(), { value: [], error: null })
        served = true
        break
      } catch (cause) {
        if (cause?.code === "ERR_ASSERTION") throw cause
        await delay(50)
      }
    }
    assert.equal(served, true, `Root failed to serve independently: ${stderr}`)
    const unauthenticated = await fetch(url)
    assert.equal(unauthenticated.status, 401)
    await unauthenticated.body.cancel()
  } finally {
    // Root owns shutdown. Closing the supervising process's pipe should
    // release its listener, without terminating an unrelated Host or Chat.
    child.stdin.end()
    const exited = await Promise.race([
      new Promise(resolve => child.once("exit", () => resolve(true))),
      delay(2000).then(() => false),
    ])
    if (!exited && child.exitCode === null) child.kill()
    await rm(databaseRoot, { recursive: true, force: true })
  }
})
