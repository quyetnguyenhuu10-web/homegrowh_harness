import assert from "node:assert/strict"
import { test } from "node:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { startBackendProcess } from "../dist/backend_process.public.js"
import { openBackendEventRelay } from "../dist/backend_event_relay.public.js"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const entrypoint = resolve(root, "backend/dist/main.mjs")
const supervisor = resolve(root, "Debug/job_owner.exe")
const electron = resolve(root, "host/desktop/node_modules/electron/dist/electron.exe")
const prerequisites = process.platform === "win32"
  && [entrypoint, supervisor, electron].every(existsSync)

test("server-owned native supervisor spawns CANONICAL backend/dist/main.mjs and preserves bootstrap/open/SQLite", {
  timeout: 90_000,
  skip: prerequisites ? false : "requires Windows, canonical backend build, Electron Node and native Job supervisor",
}, async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-canonical-server-backend-"))
  const workspace = join(directory, "workspace")
  await mkdir(workspace)
  let backend
  let relay
  try {
    backend = await startBackendProcess({
      root,
      executable: electron,
      entrypoint,
      jobOwnerExecutable: supervisor,
      workspace,
      conversationId: "new",
      runtimeConfig: resolve(root, "configs/runtimev2.toml"),
      databaseRoot: join(directory, "database"),
      mcpConfig: resolve(root, "configs/mcp.toml"),
      modelGrant: "server-owned-native-test-grant",
      startupTimeoutMs: 30_000,
      shutdownTimeoutMs: 30_000,
    })
    assert.equal(backend.status, "ready")
    assert.match(backend.url, /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{48}\/index\.html$/)
    assert.equal(backend.apiUrl, new URL("api", backend.url).href)
    assert.match(backend.ownerToken, /^[a-f0-9]{64}$/,
      "A managed backend needs a distinct private server-owner bearer")
    assert.equal(backend.url.includes(backend.ownerToken), false)
    assert.equal(backend.apiUrl.includes(backend.ownerToken), false)
    // The backend's original URL bearer alone must NOT be sufficient for
    // direct Send/Stop/etc. This request must be blocked before JSON parsing
    // or any Session side effect, including when a caller knows the URL.
    for (const [label, headers] of [
      ["missing", { "content-type": "application/json" }],
      ["wrong", { "content-type": "application/json",
        "X-HH-Gateway-Owner": "0".repeat(64) }],
    ]) {
      const direct = await fetch(backend.apiUrl, { method: "POST", headers,
        body: JSON.stringify({ request: { method: "send",
          input: { type: "send", id: "forbidden-" + label, conversationId: "unknown",
            text: "must not execute", items: { model_id: "unknown", access: "none" } } } }) })
      assert.equal(direct.status, 403, "Managed backend allowed " + label + " owner header")
      assert.equal((await direct.text()).includes(backend.ownerToken), false)
    }
    const request = async input => {
      const response = await fetch(backend.apiUrl, {
        method: "POST",
        headers: { "content-type": "application/json",
          "X-HH-Gateway-Owner": backend.ownerToken },
        body: JSON.stringify({ request: input }),
      })
      assert.equal(response.status, 200)
      const packet = await response.json()
      assert.equal(packet.error, null, JSON.stringify(packet.error))
      return packet.value
    }
    const boot = await request({ method: "bootstrap" })
    assert.equal(typeof boot.selectedId, "string")
    await request({ method: "open", conversationId: boot.selectedId,
      viewId: "server-owned-native-smoke" })
    // Two independent devices may attach as secondary views to ONE backend.
    // Closing one viewport must not invalidate the other viewport or create
    // another Session/Conversation DB owner. Authorization is the Gateway's
    // separate responsibility; this proves only backend view isolation.
    await request({ method: "open", conversationId: boot.selectedId,
      viewId: "device-a-secondary-view", secondary: true })
    await request({ method: "open", conversationId: boot.selectedId,
      viewId: "device-b-secondary-view", secondary: true })
    const deviceA = await request({ method: "resync", conversationId: boot.selectedId,
      viewId: "device-a-secondary-view" })
    const deviceB = await request({ method: "resync", conversationId: boot.selectedId,
      viewId: "device-b-secondary-view" })
    assert.equal(deviceA.viewId, "device-a-secondary-view")
    assert.equal(deviceB.viewId, "device-b-secondary-view")
    assert.equal(await request({ method: "release_view", conversationId: boot.selectedId,
      viewId: "device-a-secondary-view" }), true)
    const survivor = await request({ method: "resync", conversationId: boot.selectedId,
      viewId: "device-b-secondary-view" })
    assert.equal(survivor.viewId, "device-b-secondary-view")
    const pending = await request({ method: "workspace_access_pending" })
    assert.deepEqual(pending, [])
    assert.equal(backend.status, "ready")
    // Exercise the real canonical backend's durable /events-after endpoint
    // through the actual server-side verified SQLite consumer, not a mock.
    // Initial global/view-scoped events are deliberately NOT released to an
    // unauthenticated device; applying their source cursor is still durable.
    relay = openBackendEventRelay({
      dbFile: join(directory, "server-event-relay.sqlite"),
      streamEpoch: "server-native-event-relay-proof",
      backends: [{ backendId: "canonical", apiUrl: backend.apiUrl }],
      users: [{ userId: "owner", clientIds: ["desktop", "mobile"],
        conversations: [{ conversationId: boot.selectedId, backendId: "canonical" }] }],
    })
    const collected = await relay.catchUp("canonical")
    assert.equal(collected.backendId, "canonical")
    assert.match(collected.streamEpoch, /^[0-9a-f-]{36}$/)
    assert.ok(BigInt(collected.cursor) >= 1n,
      "canonical backend must persist actual startup events before SSE")
    const replayed = await relay.catchUp("canonical")
    assert.equal(replayed.received, 0, "read-only catch-up must not duplicate backend events")
  } finally {
    relay?.close()
    if (backend) {
      await backend.stop()
      assert.equal(backend.status, "stopped")
    }
    await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 })
  }
})
