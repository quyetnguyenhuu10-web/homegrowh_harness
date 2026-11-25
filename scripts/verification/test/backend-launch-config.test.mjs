import { test } from "node:test"
import assert from "node:assert/strict"
import { resolve, join } from "node:path"
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { backendLaunchConfig, backendExecutablePaths, prepareManualLaunchStorage } from "../../backend-launch-config.mjs"

const root = resolve("fixture-checkout")
const path = (...parts) => resolve(root, ...parts)

test("explicit installations resolve deployed binaries, not checkout targets", () => {
  assert.deepEqual(backendExecutablePaths(root, {
    HH_ROOT_INSTALLATION: "root-install", HH_CHAT_APP_ROOT: "chat-install",
  }, ".exe"), {
    rootEntry: path("root-install/bin/hh-root-transport-g4.exe"),
    chatEntry: path("chat-install/bin/hh-chat-backend.exe"),
  })
})

test("checkout build defaults and explicit executable overrides stay independent", () => {
  assert.deepEqual(backendExecutablePaths(root, { HH_ROOT_EXECUTABLE: "custom/root.exe" }, ".exe"), {
    rootEntry: path("custom/root.exe"),
    chatEntry: path("workspace-backend/build/release/hh-chat-backend.exe"),
  })
})

// BACKEND-001 owner clarification B16: default locators are separate;
// shared legacy compatibility now requires an explicit shared installation.
test("default startup uses separate owner-local config paths", () => {
  const c = backendLaunchConfig(root, {})
  assert.equal(c.rootRuntime, path("session-backend/configs/runtimev2.toml"))
  assert.equal(c.chatRuntime, path("workspace-backend/standalone/configs/runtimev2.toml"))
  assert.equal(c.rootRegistry, path("session-backend/configs/model_protocol.json"))
  assert.equal(c.chatRegistry, path("workspace-backend/standalone/configs/model_protocol.json"))
  assert.equal(c.desktopRuntime, c.chatRuntime)
})

for (const key of ["HH_ROOT_NATIVE_CONFIG", "HH_CHAT_RUNTIME_PATH", "HH_RUNTIME_CONFIG_PATH"]) {
  test("legacy single runtime override remains shared: " + key, () => {
    const c = backendLaunchConfig(root, { HH_ROOT_INSTALLATION: root, HH_CHAT_APP_ROOT: root, [key]: "custom/runtime.toml" })
    assert.equal(c.rootRuntime, path("custom/runtime.toml"))
    assert.equal(c.chatRuntime, c.rootRuntime)
    assert.equal(c.desktopRuntime, c.rootRuntime)
  })
}
for (const key of ["HH_ROOT_PROTOCOL_PATH", "HH_CHAT_PROTOCOL_PATH"]) {
  test("legacy single protocol override remains shared: " + key, () => {
    const c = backendLaunchConfig(root, { HH_ROOT_INSTALLATION: root, HH_CHAT_APP_ROOT: root, [key]: "custom/registry.json" })
    assert.equal(c.rootRegistry, path("custom/registry.json"))
    assert.equal(c.chatRegistry, c.rootRegistry)
  })
}

test("separate installations never derive config locations from the other owner", () => {
  const c = backendLaunchConfig(root, {
    HH_ROOT_INSTALLATION: "root-install", HH_CHAT_APP_ROOT: "chat-install",
    HH_ROOT_NATIVE_CONFIG: "root-runtime.toml", HH_ROOT_PROTOCOL_PATH: "root-registry.json",
    HH_ROOT_CWD: "root-cwd", HH_CHAT_CWD: "chat-cwd",
  })
  assert.equal(c.rootRuntime, path("root-runtime.toml"))
  assert.equal(c.rootRegistry, path("root-registry.json"))
  assert.equal(c.chatRuntime, path("chat-install/configs/runtimev2.toml"))
  assert.equal(c.chatRegistry, path("chat-install/configs/model_protocol.json"))
  assert.equal(c.rootCwd, path("root-cwd"))
  assert.equal(c.chatCwd, path("chat-cwd"))
  assert.equal(c.desktopRuntime, c.chatRuntime)
})

test("explicitly independent runtime and registry locators remain supported", () => {
  const c = backendLaunchConfig(root, {
    HH_ROOT_NATIVE_CONFIG: "root/runtime.toml", HH_CHAT_RUNTIME_PATH: "chat/runtime.toml",
    HH_ROOT_PROTOCOL_PATH: "root/protocol.json", HH_CHAT_PROTOCOL_PATH: "chat/protocol.json",
  })
  assert.equal(c.rootRuntime, path("root/runtime.toml"))
  assert.equal(c.chatRuntime, path("chat/runtime.toml"))
  assert.equal(c.rootRegistry, path("root/protocol.json"))
  assert.equal(c.chatRegistry, path("chat/protocol.json"))
})


test("manual checkout startup uses existing configured storage without altering standalone deployment defaults", async () => {
  const checkout = await mkdtemp(join(tmpdir(), "hh-manual-launch-"))
  try {
    await mkdir(join(checkout, "configs"))
    await writeFile(join(checkout, "configs/backend.toml"), '[storage]\nconversation_root = "../existing-root"\ncatalog_db = "../existing-root/catalog.sqlite"')
    await writeFile(join(checkout, "configs/chat-workspace.toml"), '[storage]\nworkspace_db_directory = "../existing-workspace"')
    await mkdir(join(checkout, "existing-workspace"))
    await writeFile(join(checkout, "existing-workspace/workspace.sqlite"), "fixture")
    const env = prepareManualLaunchStorage(checkout, {})
    assert.equal(env.HH_ROOT_DATABASE, join(checkout, "existing-root"))
    assert.equal(env.HH_ROOT_CATALOG_DB, join(checkout, "existing-root/catalog.sqlite"))
    assert.equal(env.HH_CHAT_WORKSPACE_ROOT, join(checkout, "existing-workspace"))
    assert.equal(env.HH_CHAT_INITIAL_REPOSITORY, undefined)
    const explicit = { HH_ROOT_DATABASE: "custom-root", HH_CHAT_APP_ROOT: "external-chat" }
    assert.deepEqual(prepareManualLaunchStorage(checkout, explicit), explicit)
    await rm(join(checkout, "existing-workspace/workspace.sqlite"))
    assert.equal(prepareManualLaunchStorage(checkout, {}).HH_CHAT_INITIAL_REPOSITORY, checkout)
  } finally { await rm(checkout, { recursive: true, force: true }) }
})
