// Explicit physical regression: node --test scripts/verification/rust-desktop-startup.test.mjs
// Requires the real release binaries, Electron bundle and installed Native.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { availableRootPort } from "../app.mjs"
import { installedExecutable } from "../runtime-install.mjs"

const root = fileURLToPath(new URL("../../", import.meta.url))
for (const [mode, expected] of [
  ["--check-desktop", /Actual Electron renderer bootstrap PASS/],
]) test(`real Rust stack through the production launcher ${mode}`, { timeout: 60000 }, async () => {
  const temp = await mkdtemp(join(tmpdir(), "hh-rust-desktop-"))
  const native = installedExecutable("homegrowth_harness.exe")
  const runtime = join(temp, "runtimev2.toml")
  const registry = join(temp, "model_protocol.json")
  const profile = join(temp, "profile")
  let child, output = ""
  try {
    await mkdir(join(temp, "repo"))
    const q = JSON.stringify
    await writeFile(runtime, `version=2\n[runtime]\ntool_result_timeout_ms=15000\n[runtime.tool_runtime_executable]\npath=${q(native)}\n[runtime.session_runtime_executable]\npath=${q(native)}\n[runtime.tool_definitions]\npath='tools.json'\n[permissions]\nnetwork_access=['none']\n`)
    await writeFile(join(temp, "tools.json"), "[]")
    // The current manager starts the real provider apps. Supply their actual
    // protocol definitions, not fabricated aliases, in the isolated registry.
    const sourceRegistry = join(root, "workspace-backend/standalone/configs/model_protocol.json")
    const source = JSON.parse(await readFile(sourceRegistry, "utf8"))
    const protocols = { fixture: { transport_provider: "openai", request: { endpoint: "/v1/chat/completions" } } }
    for (const id of ["mock_responses", "antigravity_responses"]) {
      const entry = structuredClone(source.protocols[id])
      for (const key of ["history","usage","tools_use"])
        if (typeof entry[key] === "string") entry[key] = resolve(sourceRegistry, "..", entry[key])
      protocols[id] = entry
    }
    await writeFile(registry, q({ protocols }))
    await writeFile(join(temp, "providers.toml"), "[[provider]]\nid='fixture-provider'\ntransport='http_sse'\n")
    await writeFile(join(temp, "settings.toml"), "active_model='fixture-model'\n[[model]]\nmodel_id='fixture-model'\nname='Fixture'\nprovider_id='fixture-provider'\nprotocol_id='fixture'\ncredential_id='unused-fixture'\nactive_endpoint='https://example.invalid'\ncontext_limit=10000\ncompact_threshold=8000\ncompaction_prompt_path='prompt.txt'\nreasoning_efforts=['low']\nreasoning_effort='low'\n")
    await writeFile(join(temp, "prompt.txt"), "Bootstrap only. No provider requests.")
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("HH_")))
    Object.assign(env, {
      HH_ROOT_API_PORT: String(await availableRootPort(0)),
      HH_ROOT_INSTALLATION: root, HH_CHAT_APP_ROOT: root,
      HH_ROOT_NATIVE_CONFIG: runtime, HH_CHAT_RUNTIME_PATH: runtime, HH_RUNTIME_CONFIG_PATH: runtime,
      HH_ROOT_PROTOCOL_PATH: registry, HH_CHAT_PROTOCOL_PATH: registry,
      HH_ROOT_DATABASE: join(temp, "db"), HH_CHAT_WORKSPACE_ROOT: join(temp, "workspace"),
      HH_CHAT_INITIAL_REPOSITORY: join(temp, "repo"), HH_CHAT_INITIAL_CONVERSATION_ID: "rust-desktop-startup",
      HH_CHAT_NATIVE_EXECUTABLE: native, HH_CHAT_MCP_CONFIG_PATH: join(temp, "mcp.toml"),
      HH_DESKTOP_PROFILE: profile,
      ...(process.env.HH_EXECUTABLE_DIR ? { HH_EXECUTABLE_DIR: process.env.HH_EXECUTABLE_DIR } : {}),
      HH_ROOT_EXECUTABLE: resolve(process.env.HH_ROOT_EXECUTABLE ?? join(root, "session-backend/build/release/hh-root-transport-g4.exe")),
      HH_CHAT_EXECUTABLE: resolve(process.env.HH_CHAT_EXECUTABLE ?? join(root, "workspace-backend/build/release/hh-chat-backend.exe")),
      HH_HOST_RUNTIME_EXECUTABLE: resolve(process.env.HH_HOST_RUNTIME_EXECUTABLE ?? join(root, "host/runtime/target/release/hh-host-runtime.exe")),
    })
    child = spawn(process.execPath, [resolve(root, "scripts/start-all.mjs"), mode], {
      cwd: root, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    })
    for (const stream of [child.stdout, child.stderr]) stream.on("data", data => { output = (output + data).slice(-65536) })
    const code = await new Promise((done, fail) => {
      child.once("error", fail)
      child.once("close", done)
    })
    assert.equal(code, 0, output)
    assert.match(output, expected)
    assert.match(output, /Khoi dong Rust doc lap/)
    assert.match(output, /Da dung cac tien trinh do script tao/)
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill()
    await rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})
