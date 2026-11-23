import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { installChatWorkspace, installOwners, builtBeforeConsumers } from "../../chat-workspace/install.mjs"
const root = fileURLToPath(new URL("../../../", import.meta.url))
const read = file => readFileSync(resolve(root, file), "utf8")

test("Timeline SDK builds before packed consumers and has no runtime/peer/workspace dependencies", async () => {
  const sdk = "package/conversation-timeline"
  const manifest = JSON.parse(read(sdk + "/package.json"))
  assert.deepEqual(manifest.dependencies ?? {}, {})
  assert.deepEqual(manifest.peerDependencies ?? {}, {})
  for (const hook of ["preinstall", "install", "postinstall", "prepare"]) assert.equal(manifest.scripts[hook], undefined)
  for (const operation of ["build", "test", "typecheck"]) assert.ok(manifest.scripts[operation])
  assert.ok(builtBeforeConsumers.has(sdk))
  const calls = []
  await installChatWorkspace({ root, npmCli: resolve(root, "npm-cli-fixture.js"), detach: async () => false,
    run: (_command, args) => { calls.push(args.slice(1)); return { status: 0 } } })
  const build = calls.findIndex(args => args[0] === "run" && args[3] === resolve(root, sdk))
  for (const owner of ["package/chat-workspace", "plugins/chat-workspace"]) {
    assert.ok(installOwners.indexOf(sdk) < installOwners.indexOf(owner))
    const install = calls.findIndex(args => args[1] === "--prefix" && args[2] === resolve(root, owner))
    assert.ok(build >= 0 && build < install)
    assert.ok(calls[install].includes("--install-links=true"))
    assert.equal(JSON.parse(read(owner + "/package.json")).dependencies["@hh/conversation-timeline"],
      owner === "package/chat-workspace" ? "file:../conversation-timeline" : "file:../../package/conversation-timeline")
  }
})

test("Chat Web and Mobile compose public Timeline SDK without copied cursor/row owners", () => {
  for (const variant of ["web", "mobile"]) {
    const source = `package/chat-workspace-${variant}/src/backend/`
    const worker = read(source + "session_row_ram.worker.ts")
    const workerEntry = read(source + "session_row_ram.worker.public.ts")
    const host = read(source + "host.public.ts")
    const paging = read(source + "paging.ts")
    const transcript = read(source + "transcript.ts")
    const policy = read(source + "session_row_ram.ts")
    assert.match(workerEntry, /from "@hh\/conversation-timeline\/timeline"/)
    assert.match(host, /from "@hh\/conversation-timeline\/viewport"/)
    assert.match(host, /from "@hh\/conversation-timeline\/transcript"/)
    assert.match(host, /from "@hh\/parse-token"/)
    for (const adapter of [workerEntry, host, paging, transcript])
      assert.doesNotMatch(adapter, /conversation-timeline\/(?:src|dist)/)
    assert.match(workerEntry, /installSessionRowWorker/)
    assert.match(worker, /export function installSessionRowWorker/)
    assert.match(worker, /createConversationTimeline/)
    assert.doesNotMatch(worker, /positions: Map|ordinals: Map|timeline: ChatRenderItem\[\]/)
    assert.match(paging, /createWindow\(\{ pageSize: PAGE_SIZE, maxRows: MAX_RENDER_ROWS/)
    assert.match(host, /createTimelineWindow\)/)
    assert.match(paging, /missingIndexedAnchor/)
    assert.match(paging, /const visible = window\.ids\(\)/)
    assert.doesNotMatch(paging, /let visible:|new Set\(visible\)|visible = new Map\(/)
    assert.match(transcript, /accumulator: transcript/)
    assert.match(host, /createTextTranscript\(/)
    assert.match(host, /createTokenDeltaParser\(/)
    assert.doesNotMatch(transcript, /new Map|thinkingStarts|lastDelta/)
    assert.match(policy, /ROW_BUFFER_WORKERS = 4/)
    assert.match(policy, /node:worker_threads/)
  }
  // Desktop's independent Chat process composes its own transcript and DSL.
  const desktop = read("package/chat-workspace/src/backend/presentation.public.ts")
  assert.match(desktop, /from "@hh\/conversation-timeline"/)
  assert.match(desktop, /createTextTranscript\(/)
  assert.match(desktop, /createTokenDeltaParser\(/)
})
