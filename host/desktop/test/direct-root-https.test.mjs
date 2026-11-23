import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdtemp, mkdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"
import { startIndependentBackendFixture } from "../scripts/independent-backend-fixture.mjs"

const root = resolve(import.meta.dirname, "../../..")
const installed = "C:/Program Files/Git/usr/bin/openssl.exe"
const openssl = process.platform === "win32" && existsSync(installed) ? installed : "openssl"
const available = spawnSync(openssl, ["version"], { windowsHide: true }).status === 0

test("Chat calls its configured Root endpoint over verified HTTPS without a relay", {
  skip: !available && "The test certificate generator is unavailable",
  timeout: 45000,
}, async () => {
  const temp = await mkdtemp(join(tmpdir(), "hh-root-chat-tls-"))
  const repo = join(temp, "repo")
  const databaseRoot = join(temp, "data")
  const workspaceRoot = join(temp, "chat")
  const cert = join(temp, "root.cert.pem")
  const key = join(temp, "root.key.pem")
  let fixture
  try {
    await mkdir(repo)
    const created = spawnSync(openssl, ["req", "-x509", "-newkey", "rsa:2048", "-sha256", "-nodes",
      "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1",
      "-days", "1", "-keyout", key, "-out", cert], {
      windowsHide: true, encoding: "utf8", env: { ...process.env, MSYS2_ARG_CONV_EXCL: "*" },
    })
    assert.equal(created.status, 0, created.stderr || created.error?.message)
    fixture = await startIndependentBackendFixture({ root, repository: repo,
      databaseRoot, workspaceRoot, tls: { cert, key } })
    const result = await fetch(new URL("/v1/chat/requests", fixture.chatModelUrl), {
      method: "POST", signal: AbortSignal.timeout(15000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ request: { method: "create", repositoryPath: repo } }),
    }).then(response => response.json())
    assert.equal(result.error, null, JSON.stringify(result.error))
    assert.match(result.value.id, /^[a-f0-9-]{36}$/)
    assert.equal(result.value.repositoryPath, repo)
  } finally {
    await fixture?.close()
    await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
