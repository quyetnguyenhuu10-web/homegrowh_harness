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
  const owner = "plugins/chat-workspace"
  assert.ok(installOwners.indexOf(sdk) < installOwners.indexOf(owner))
  const install = calls.findIndex(args => args[1] === "--prefix" && args[2] === resolve(root, owner))
  assert.ok(build >= 0 && build < install)
  assert.ok(calls[install].includes("--install-links=true"))
  assert.equal(JSON.parse(read(owner + "/package.json")).dependencies["@hh/conversation-timeline"],
    "file:../../package/conversation-timeline")
  assert.equal(JSON.parse(read("workspace-frontend/package.json")).dependencies["@hh/conversation-timeline"], undefined)
})

test("Desktop uses the independent Rust Workspace timeline owner", () => {
  const views = read("workspace-backend/src/conversation/conversation_views.rs")
  const endpoint = read("workspace-backend/src/transport/endpoint_workspace.rs")
  const manifest = read("workspace-backend/Cargo.toml")
  assert.match(manifest, /name = "hh-chat-backend"/)
  assert.doesNotMatch(manifest, /session-backend|hh-root-backend\s*=/)
  assert.match(endpoint, /views: ConversationViews::new\(/)
  assert.match(endpoint, /RootEndpointClient/)
  assert.match(views, /timeline_window::TimelineWindow/)
  assert.match(views, /const PAGE: usize = 120;/)
  assert.match(views, /const MAX_ROWS: usize = 240;/)
  assert.match(views, /TimelineWindow::new\(PAGE as f64, MAX_ROWS as f64/)
  assert.match(views, /Some\("page"\) => self\.page\(&input\)\.await/)
  const fixture = read("tests/desktop-renderer/test/stream_scroll/history_traversal.tsx")
  assert.match(fixture, /from '@hh\/conversation-timeline\/viewport'/)
  assert.match(fixture, /createTimelineWindow<ChatRenderItem>/)
  assert.doesNotMatch(fixture, /createIndexedHistoryPaging/)
})
