import assert from "node:assert/strict"
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { test } from "node:test"
import { startServerMain } from "../runner/dist/main.public.js"
import {
  parseWorkspaceReady, startBackendProcess,
} from "../dist/backend_process.public.js"

const TOKEN = "a".repeat(48)
const PARENT = resolve(".")

function fixtureFile(dir, mode = "ready") {
  const folder = join(dir, "backend")
  mkdirSync(folder, { recursive: true })
  const filename = join(folder, "main." + mode + ".mjs")
  // An actual child process, not a mocked child_process.spawn method. Emulate
  // Chat Workspace's existing newline-delimited readiness and private GET.
  writeFileSync(filename, `
    import { createServer } from "node:http";
    const mode = ${JSON.stringify(mode)};
    const token = ${JSON.stringify(TOKEN)};
    const base = "/" + token + "/";
    const serve = createServer((req,res) => {
      if(req.url === base + "index.html" && req.method === "GET") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<!doctype html><title>Fixture Backend</title>");
      } else if(req.url === base + "api" && req.method === "POST") {
        const owner = process.env.HH_CHAT_GATEWAY_OWNER_TOKEN;
        if(mode !== "unguarded" && req.headers["x-hh-gateway-owner"] !== owner) {
          res.writeHead(403).end(); return;
        }
        let input="";
        req.on("data", x => input += String(x));
        req.on("end", () => {
          let command;
          try { command = JSON.parse(input).request; }
          catch { res.writeHead(400).end(); return; }
          const value = command.method === "edit_draft" ? {
            type:"intervention",id:command.draftId,conversationId:command.conversationId,
            text:command.text,status:"queued"
          } : {accepted:true,sendId:"send-1"};
          res.writeHead(200,{"content-type":"application/json"});
          res.end(JSON.stringify({value,error:null}));
        });
      } else res.writeHead(404).end();
    });
    if (mode === "timeout") {
      setInterval(() => {}, 1000);
    } else if (mode === "early_exit") {
      process.exit(7);
    } else if (mode === "invalid") {
      process.stdout.write(JSON.stringify({type:"workspace_ready", url:"http://example.com:1"}) + "\\n");
    } else if (mode === "stale") {
      process.stdout.write(JSON.stringify({type:"workspace_ready",
        url:"http://127.0.0.1:19001/" + token + "/index.html"}) + "\\n");
    } else {
      serve.listen(0, "127.0.0.1", () => {
        const port = serve.address().port;
        const url = "http://127.0.0.1:" + port + base + "index.html";
        const ready = JSON.stringify({type:"workspace_ready",url});
        process.stdout.write(ready + "\\n");
        if (mode === "duplicate") process.stdout.write(ready + "\\n");
        if (mode === "crash") setTimeout(()=>process.exit(47), 150);
        if (mode === "crash_later") setTimeout(()=>process.exit(47), 1500);
      });
    }
    process.stdin.on("end", () => serve.close(() => process.exit(0)));
    process.stdin.resume();
  `, "utf8")
  return filename
}

async function setup(mode, fn) {
  const root = mkdtempSync(join(tmpdir(), "hh-owned-backend-"))
  const entrypoint = fixtureFile(root, mode)
  const spec = { root, executable: process.execPath, entrypoint,
    // The suite runs many SQLite, HTTP and Native tests concurrently on
    // Windows; allow cold Node startup without weakening the explicit timeout
    // and malformed-readiness tests below.
    startupTimeoutMs: 5000, shutdownTimeoutMs: 750 }
  try { await fn({ root, spec }) }
  finally { rmSync(root, { recursive: true, force: true }) }
}

test("strict workspace_ready parser refuses non-loopback, weak bearer, stale paths, LAN", () => {
  const url = "http://127.0.0.1:45678/" + TOKEN + "/index.html"
  assert.deepEqual(parseWorkspaceReady(JSON.stringify({ type: "workspace_ready", url })),
    { url, apiUrl: "http://127.0.0.1:45678/" + TOKEN + "/api" })
  for (const bad of [
    { type: "workspace_ready", url: "http://localhost:1/" + TOKEN + "/index.html" },
    { type: "workspace_ready", url: "http://192.168.1.12:1/" + TOKEN + "/index.html" },
    { type: "workspace_ready", url: "https://127.0.0.1:1/" + TOKEN + "/index.html" },
    { type: "workspace_ready", url: "http://127.0.0.1:1/token/index.html" },
    { type: "workspace_ready", url: "http://127.0.0.1:1/" + TOKEN + "/api" },
    { type: "workspace_ready", url: url + "#secret" },
    { type: "workspace_ready", url: url, remote_url: url },
    { type: "other", url },
    { type: "workspace_ready", url, forgedOwner: "user-2" },
  ]) {
    assert.throws(() => parseWorkspaceReady(JSON.stringify(bad)),
      issue => issue.type === "protocol_error"
        && !JSON.stringify(issue).includes(TOKEN))
  }
  assert.throws(() => parseWorkspaceReady("not JSON"),
    issue => issue.type === "protocol_error")
})

test("trusted fixture child is spawned, endpoint verified, then stopped without orphan", async () => {
  await setup("ready", async ({ root, spec }) => {
    let unexpected = 0
    const backend = await startBackendProcess(spec, {
      allowDirectForTests: true, onUnavailable() { unexpected++ },
    })
    const before = backend.pid
    assert.ok(before > 0)
    assert.equal(backend.status, "ready")
    assert.match(backend.ownerToken, /^[a-f0-9]{64}$/)
    assert.match(backend.apiUrl, /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{48}\/api$/)
    const response = await fetch(backend.apiUrl, {
      method: "POST", headers: { "content-type": "application/json",
        "X-HH-Gateway-Owner": backend.ownerToken },
      body: JSON.stringify({ request: { method: "cancel", conversationId: "conv-1" } }),
    })
    assert.deepEqual(await response.json(),
      { value: { accepted: true, sendId: "send-1" }, error: null })
    assert.ok(root)
    await backend.stop()
    await backend.stop()
    assert.equal(backend.status, "stopped")
    assert.equal(unexpected, 0)
    assert.equal((await backend.exited).code, 0)
  })
})

test("readiness fails closed when an older Backend ignores managed mutation owner guard", async () => {
  await setup("unguarded", async ({ spec }) => {
    await assert.rejects(startBackendProcess(spec, { allowDirectForTests: true }),
      issue => issue.type === "owner_guard_unavailable"
        && issue.operation === "readiness")
  })
})

test("two server-owned backend processes have independent owner tokens with no cross-child replay", async () => {
  await setup("ready", async ({ spec }) => {
    const first = await startBackendProcess(spec, { allowDirectForTests: true })
    let second
    try {
      second = await startBackendProcess(spec, { allowDirectForTests: true })
      assert.match(first.ownerToken, /^[a-f0-9]{64}$/)
      assert.match(second.ownerToken, /^[a-f0-9]{64}$/)
      assert.notEqual(first.ownerToken, second.ownerToken)
      for (const backend of [first, second]) {
        assert.equal(backend.url.includes(backend.ownerToken), false)
        assert.equal(backend.apiUrl.includes(backend.ownerToken), false)
      }
      const body = JSON.stringify({ request: { method: "cancel",
        conversationId: "conv-1" } })
      const cross = await fetch(second.apiUrl, {
        method: "POST",
        headers: { "content-type": "application/json",
          "X-HH-Gateway-Owner": first.ownerToken },
        body,
      })
      assert.equal(cross.status, 403)
      const own = await fetch(second.apiUrl, {
        method: "POST",
        headers: { "content-type": "application/json",
          "X-HH-Gateway-Owner": second.ownerToken },
        body,
      })
      assert.equal(own.status, 200)
      assert.deepEqual(await own.json(),
        { value: { accepted: true, sendId: "send-1" }, error: null })
    } finally {
      if (second) await second.stop()
      await first.stop()
    }
  })
})

test("startup validates paths before spawn and requires native supervisor in production", async () => {
  await setup("ready", async ({ spec }) => {
    await assert.rejects(startBackendProcess(spec),
      issue => issue.type === "supervisor_required")
    await assert.rejects(startBackendProcess({ ...spec, entrypoint: join(tmpdir(), "other.mjs") },
      { allowDirectForTests: true }),
    issue => issue.type === "dependency_unavailable" || issue.type === "invalid_argument")
    await assert.rejects(startBackendProcess({ ...spec, executable: "relative.exe" },
      { allowDirectForTests: true }), issue => issue.type === "invalid_argument")
    await assert.rejects(startBackendProcess({ ...spec, startupTimeoutMs: 0 },
      { allowDirectForTests: true }), issue => issue.type === "invalid_argument")
  })
})

test("malformed and duplicate readiness are rejected without leaving a child", async () => {
  for (const mode of ["invalid", "duplicate", "early_exit"]) {
    await setup(mode, async ({ spec }) => {
      await assert.rejects(startBackendProcess(spec, { allowDirectForTests: true }).then(
        async unexpected => {
          await unexpected.stop() // Fail-safe fixture cleanup before assertion.
          return unexpected
        }),
        issue => issue.source === "harness_server" && issue.operation === "readiness")
    })
  }
})

test("unbound stale bearer endpoint is not accepted as ready", async () => {
  await setup("stale", async ({ spec }) => {
    await assert.rejects(startBackendProcess(spec, { allowDirectForTests: true }),
      issue => issue.type === "dependency_unavailable" && issue.operation === "readiness")
  })
})

test("readiness timeout kills owned child, never auto-restarts", async () => {
  await setup("timeout", async ({ spec }) => {
    const started = Date.now()
    await assert.rejects(startBackendProcess({ ...spec, startupTimeoutMs: 60 },
      { allowDirectForTests: true }), issue => issue.type === "timeout")
    assert.ok(Date.now() - started < 5000)
  })
})

test("unexpected backend crash becomes unavailable exactly once; no auto-restart", async () => {
  await setup("crash", async ({ spec }) => {
    const failures = []
    const backend = await startBackendProcess(spec, {
      allowDirectForTests: true,
      onUnavailable(exit) { failures.push(exit) },
    })
    const ended = await backend.exited
    assert.equal(ended.code, 47)
    assert.equal(backend.status, "unavailable")
    assert.deepEqual(failures, [{ code: 47, signal: null }])
    await backend.stop()
    assert.equal(failures.length, 1)
  })
})

test("native Job supervisor wraps child when executable is available", {
  skip: process.platform !== "win32"
    || !existsSync(resolve(PARENT, "../Debug/job_owner.exe")),
}, async () => {
  await setup("ready", async ({ spec }) => {
    const jobOwner = resolve(PARENT, "../Debug/job_owner.exe")
    const backend = await startBackendProcess({ ...spec, jobOwnerExecutable: jobOwner })
    assert.equal(backend.status, "ready")
    await backend.stop()
    assert.equal(backend.status, "stopped")
  })
})

test("runner owns 2 supervised backends: crash fail-closes ingress and stops sibling", {
  skip: process.platform !== "win32"
    || !existsSync(resolve(PARENT, "../Debug/job_owner.exe")),
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "hh-multi-supervised-"))
  const nativeJob = resolve(PARENT, "../Debug/job_owner.exe")
  const dying = fixtureFile(root, "crash_later")
  const sibling = fixtureFile(root, "ready")
  const file = join(root, "local.server.json")
  const token = "backend-managed-token-" + "z".repeat(48)
  const spawnSpec = entrypoint => ({
    root, executable: process.execPath, entrypoint,
    jobOwnerExecutable: nativeJob,
    startupTimeoutMs: 2000, shutdownTimeoutMs: 1000,
  })
  writeFileSync(file, JSON.stringify({
    dbFile: join(root, "journal.sqlite"), streamEpoch: "test-owned-epoch",
    backends: [
      { backendId: "first", spawn: spawnSpec(dying) },
      { backendId: "second", spawn: spawnSpec(sibling) },
    ],
    users: [{ userId: "only-user", clientIds: ["desktop"],
      conversations: [{ conversationId: "conversation-1", backendId: "first" }] }],
  }), "utf8")
  let service
  try {
    service = await startServerMain({
      HH_SERVER_CONFIG_FILE: file,
      HH_SERVER_INTERNAL_TOKEN: token,
      HH_SERVER_PORT: "0",
    })
    assert.equal(service.backendStatuses().length, 2)
    assert.deepEqual(service.backendStatuses().map(item => item.status), ["ready", "ready"])
    const until = Date.now() + 6000
    while (!service.stats().fatal && Date.now() < until) await delay(25)
    assert.equal(service.stats().fatal, true, "Unexpected backend exit must fail-fast")
    while (service.backendStatuses().some(item => item.status === "ready")
      && Date.now() < until) await delay(25)
    assert.equal(service.backendStatuses().some(item => item.status === "ready"), false,
      "Other managed backend was not stopped following a peer crash")
    await assert.rejects(service.close(), issue => issue.type === "unresolved")
  } finally {
    if (service && !service.stats().fatal) await service.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test("runner uses live spawned readiness URL for real Gateway -> backend command", {
  skip: process.platform !== "win32"
    || !existsSync(resolve(PARENT, "../Debug/job_owner.exe")),
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "hh-runner-spawn-api-"))
  const entrypoint = fixtureFile(root, "ready")
  const file = join(root, "local.server.json")
  const token = "server-only-secret-" + "x".repeat(48)
  writeFileSync(file, JSON.stringify({
    dbFile: join(root, "journal.sqlite"), streamEpoch: "runner-spawn-epoch",
    backends: [{ backendId: "managed", spawn: {
      root, executable: process.execPath, entrypoint,
      jobOwnerExecutable: resolve(PARENT, "../Debug/job_owner.exe"),
      startupTimeoutMs: 2000, shutdownTimeoutMs: 1000,
    } }],
    users: [{ userId: "owner", clientIds: ["desktop"],
      conversations: [{ conversationId: "conv", backendId: "managed" }] }],
  }), "utf8")
  let service
  try {
    service = await startServerMain({
      HH_SERVER_CONFIG_FILE: file,
      HH_SERVER_INTERNAL_TOKEN: token,
      HH_SERVER_PORT: "0",
    })
    assert.equal(service.backendStatuses()[0].status, "ready")
    const res = await fetch(new URL("/v1/commands", service.url), {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ requestId: "managed-stop-1",
        command: { method: "cancel", conversationId: "conv" } }),
    })
    assert.equal(res.status, 202)
    assert.equal((await res.json()).status, "queued")
    const deadline = Date.now() + 4000
    let actual
    while (Date.now() < deadline) {
      actual = service.app.readReceipt({ userId: "owner", clientId: "desktop" },
        { requestId: "managed-stop-1", conversationId: "conv", method: "cancel" })
      if (actual?.backendIncoming?.state === "applied") break
      await delay(20)
    }
    assert.equal(actual?.backendIncoming?.state, "applied")
    assert.deepEqual(JSON.parse(actual.backendIncoming.resultJson),
      { status: "accepted", accepted: true, sendId: "send-1" })
    assert.equal(service.stats().fatal, false)
    await service.close()
    assert.equal(service.backendStatuses()[0].status, "stopped")
  } finally {
    if (service && service.backendStatuses().some(entry => entry.status === "ready"))
      await service.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test("runner startup failure in second backend cleans already-ready first backend", {
  skip: process.platform !== "win32"
    || !existsSync(resolve(PARENT, "../Debug/job_owner.exe")),
}, async () => {
  const root = mkdtempSync(join(tmpdir(), "hh-runner-partial-start-"))
  const validEntry = fixtureFile(root, "ready")
  const invalidEntry = fixtureFile(root, "invalid")
  const file = join(root, "local.server.json")
  writeFileSync(file, JSON.stringify({
    dbFile: join(root, "journal.sqlite"), streamEpoch: "partial-start-epoch",
    backends: [
      { backendId: "ready", spawn: {
        root, executable: process.execPath, entrypoint: validEntry,
        jobOwnerExecutable: resolve(PARENT, "../Debug/job_owner.exe"),
        startupTimeoutMs: 2000, shutdownTimeoutMs: 1000,
      } },
      { backendId: "broken", spawn: {
        root, executable: process.execPath, entrypoint: invalidEntry,
        jobOwnerExecutable: resolve(PARENT, "../Debug/job_owner.exe"),
        startupTimeoutMs: 2000, shutdownTimeoutMs: 1000,
      } },
    ],
    users: [{ userId: "one", clientIds: ["desktop"],
      conversations: [{ conversationId: "conv", backendId: "ready" }] }],
  }), "utf8")
  try {
    await assert.rejects(startServerMain({
      HH_SERVER_CONFIG_FILE: file,
      HH_SERVER_INTERNAL_TOKEN: "prefix-" + "x".repeat(48),
      HH_SERVER_PORT: "0",
    }), issue => issue.type === "protocol_error" && issue.operation === "readiness")
  } finally {
    // A cleanup race would leave a child locking the containing directory on
    // Windows. No retries or blind force-kill of unrelated processes here.
    rmSync(root, { recursive: true, force: true })
  }
})
