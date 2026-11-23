import assert from "node:assert/strict"
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"
import { discoverChatAppRoot, resolveChatLocalConfig } from "../scripts/chat-local-config.mjs"

test("Chat discovers its installed app root and all native/config paths without Root bootstrap fields", async () => {
  const appRoot = await mkdtemp(join(tmpdir(), "hh-chat-local-config-"))
  try {
    const configDir = join(appRoot, "configs")
    const workspaceRoot = join(appRoot, "workspace-data")
    const repository = join(appRoot, "selected-repository")
    const nativeExecutable = join(appRoot, "native-runtime.exe")
    await Promise.all([mkdir(configDir), mkdir(workspaceRoot), mkdir(repository)])
    await writeFile(nativeExecutable, "installed native image")
    await writeFile(join(configDir, "chat-workspace.toml"),
      '[storage]\nworkspace_db_directory = "../workspace-data"\n[startup]\ninitial_repository_path = "../selected-repository"\n')
    await writeFile(join(configDir, "runtimev2.toml"),
      `version = 2\n[runtime]\ntool_runtime_executable = { path = "${nativeExecutable.replaceAll("\\", "/")}" }\n`)
    await writeFile(join(configDir, "model_protocol.json"), JSON.stringify({ protocols: {} }))
    const entrypoint = join(appRoot, "plugins/chat-workspace/dist/backend/workspace_service.mjs")
    assert.equal(discoverChatAppRoot(entrypoint, {}), appRoot)
    const found = await resolveChatLocalConfig({ entrypoint, env: {} })
    assert.equal(found.appRoot, appRoot)
    assert.equal(found.workspaceRoot, workspaceRoot)
    assert.equal(found.nativeExecutable, nativeExecutable)
    assert.equal(found.runtimePath, join(configDir, "runtimev2.toml"))
    assert.equal(found.protocolPath, join(configDir, "model_protocol.json"))
    assert.equal(found.initialRepositoryPath, repository)
    assert.equal(found.initialConversationId, "auto")
    assert.deepEqual(found.protocols, { protocols: {} })

    const alternateStorage = join(appRoot, "override-storage")
    await mkdir(alternateStorage)
    const override = await resolveChatLocalConfig({ entrypoint,
      env: { HH_CHAT_APP_ROOT: appRoot, HH_CHAT_WORKSPACE_ROOT: alternateStorage } })
    assert.equal(override.workspaceRoot, alternateStorage)
    await assert.rejects(resolveChatLocalConfig({ entrypoint, env: {
      HH_CHAT_APP_ROOT: appRoot, HH_CHAT_WORKSPACE_ROOT: "relative-root",
    } }), issue => issue.operation === "chat_local_config")
    const symlinkPath = join(appRoot, "redirected-storage")
    let linked = false
    try {
      await symlink(alternateStorage, symlinkPath,
        process.platform === "win32" ? "junction" : "dir")
      linked = true
    } catch (cause) {
      if (!["EPERM", "EACCES", "ENOTSUP"].includes(cause?.code)) throw cause
    }
    if (linked)
      await assert.rejects(resolveChatLocalConfig({ entrypoint, env: {
        HH_CHAT_APP_ROOT: appRoot, HH_CHAT_WORKSPACE_ROOT: symlinkPath,
      } }), issue => issue.operation === "chat_local_config")
  } finally { await rm(appRoot, { recursive: true, force: true }) }
})
