/** The test harness owns two independent Rust processes and their isolated
 * installations. Desktop receives only Chat's reported local listener URL. */
import { randomBytes } from "node:crypto"
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { parse, stringify } from "smol-toml"
import { backendExecutablePaths } from "../../../scripts/backend-launch-config.mjs"
import { installedExecutable } from "../../../scripts/runtime-install.mjs"

const json = value => JSON.stringify(value)
const readToml = async path => parse(await readFile(path, "utf8"))

function rebaseRuntime(value, source, native, templateNative) {
  if (!value || typeof value !== "object") return
  if (typeof value.path === "string") {
    const absolute = resolve(dirname(source), value.path)
    const relativeNative = value.path.replaceAll("\\", "/")
    value.path = templateNative && relativeNative === "../native/homegrowth_harness.exe"
      ? native
      : templateNative && relativeNative.startsWith("../native/")
        ? resolve(dirname(native), relativeNative.slice("../native/".length)) : absolute
  }
  for (const nested of Object.values(value)) rebaseRuntime(nested, source, native, templateNative)
}

async function copyProtocol(source, target) {
  const registry = JSON.parse(await readFile(source, "utf8"))
  const rebase = (object, fields) => {
    for (const field of fields)
      if (typeof object[field] === "string") object[field] = resolve(dirname(source), object[field])
  }
  rebase(registry, ["database_events", "tool_results", "output_images"])
  for (const protocol of Object.values(registry.protocols))
    rebase(protocol, ["history", "usage", "tools_use"])
  await writeFile(target, json(registry))
}

function start(executable, args, cwd, env, type, validate) {
  const child = spawn(executable, args, {
    cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
  })
  child.stdin.on("error", () => {})
  let errors = "", exited = false
  child.stderr.on("data", data => { errors = (errors + String(data)).slice(-16000) })
  const exit = new Promise(done => {
    child.once("error", error => { exited = true; done({ error: error.message }) })
    child.once("exit", (code, signal) => { exited = true; done({ code, signal }) })
  })
  const output = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const ready = new Promise((done, reject) => {
    const deadline = setTimeout(() => reject(Error(type + " timed out: " + errors)), 20000)
    const finish = (error, url) => {
      clearTimeout(deadline)
      if (error) reject(error)
      else done(url)
    }
    output.on("line", line => {
      let packet
      try { packet = JSON.parse(line) } catch { return }
      if (packet?.type !== type) return
      try {
        if (typeof packet.url !== "string" || !validate(packet.url))
          return finish(Error("Invalid " + type + " listener URL"))
      } catch (cause) { return finish(cause) }
      finish(null, packet.url)
    })
    void exit.then(result => finish(Error(type + " exited: " + json(result) + ": " + errors)))
  })
  const close = async () => {
    if (exited) return
    child.stdin.end()
    const deadline = setTimeout(() => {
      if (process.platform === "win32") {
        const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"],
          { windowsHide: true, stdio: "ignore" })
        killer.once("error", () => child.kill("SIGKILL"))
      } else child.kill("SIGKILL")
    }, 8000)
    try { await exit } finally { clearTimeout(deadline); output.close() }
  }
  return { ready, exit, close }
}

export async function startIndependentBackendFixture({ root, repository, databaseRoot, workspaceRoot,
  runtimePath, protocolPath, mcpConfigPath, providerOrigins = [],
  rootEntry, chatEntry, processEnv = {}, tls }) {
  root = resolve(root)
  const baseEnv = { ...process.env, ...processEnv }
  // Use checkout Rust executables by default. Explicit executable overrides
  // may point to independently built artifacts; no JavaScript backend fallback.
  const executableEnv = { ...baseEnv }
  delete executableEnv.HH_ROOT_INSTALLATION
  delete executableEnv.HH_CHAT_APP_ROOT
  const defaults = backendExecutablePaths(root, executableEnv)
  rootEntry = resolve(root, rootEntry ?? defaults.rootEntry)
  chatEntry = resolve(root, chatEntry ?? defaults.chatEntry)
  const nativeName = process.platform === "win32" ? "homegrowth_harness.exe" : "homegrowth_harness"
  const checkoutNative = resolve(root, "executable", nativeName)
  const native = resolve(root, baseEnv.HH_CHAT_NATIVE_EXECUTABLE ??
    (baseEnv.HH_EXECUTABLE_DIR ? resolve(baseEnv.HH_EXECUTABLE_DIR, nativeName)
      : existsSync(checkoutNative) ? checkoutNative : installedExecutable(nativeName)))
  for (const path of [rootEntry, chatEntry, native])
    if (!existsSync(path)) throw Error("Independent backend fixture requires provisioned executable: " + path)

  const installation = await mkdtemp(join(tmpdir(), "hh-rust-backend-fixture-"))
  const rootInstall = join(installation, "session")
  const chatInstall = join(installation, "workspace")
  const rootConfigs = join(rootInstall, "configs"), chatConfigs = join(chatInstall, "configs")
  const rootTemplate = resolve(root, "session-backend/configs")
  const chatTemplate = resolve(root, "workspace-backend/standalone/configs")
  let rootProcess, chatProcess
  const close = async () => {
    try { await chatProcess?.close() }
    finally {
      try { await rootProcess?.close() }
      finally { await rm(installation, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) }
    }
  }
  try {
    await mkdir(rootConfigs, { recursive: true })
    await mkdir(chatConfigs, { recursive: true })
    await cp(join(rootTemplate, "backend.toml"), join(rootConfigs, "backend.toml"))
    await cp(join(chatTemplate, "chat-workspace.toml"), join(chatConfigs, "chat-workspace.toml"))
    // The e2e mock provider supplies an explicit runtime/settings/registry
    // bundle. Otherwise use the inert standalone example, never live settings.
    const sourceRuntime = resolve(root, runtimePath ?? join(chatTemplate, "runtimev2.toml"))
    const runtime = await readToml(sourceRuntime)
    rebaseRuntime(runtime.runtime, sourceRuntime, native, !runtimePath)
    if (!runtimePath) {
      runtime.permissions.read_execute_roots = [root, dirname(native), resolve(repository)]
    }
    const rootRuntime = join(rootConfigs, "runtimev2.toml"), chatRuntime = join(chatConfigs, "runtimev2.toml")
    await writeFile(rootRuntime, stringify(runtime))
    await writeFile(chatRuntime, stringify(runtime))
    const settingsSource = join(dirname(sourceRuntime), "settings.toml")
    const settings = await readToml(settingsSource)
    for (const model of settings.model ?? []) {
      if (typeof model.compaction_prompt_path === "string")
        model.compaction_prompt_path = runtimePath
          ? resolve(dirname(settingsSource), model.compaction_prompt_path) : resolve(root, "COMPACTION.md")
      if (providerOrigins.length && !providerOrigins.includes(new URL(model.active_endpoint).origin))
        throw Error("Fixture model endpoint is outside the explicitly supplied provider origins")
    }
    await writeFile(join(chatConfigs, "settings.toml"), stringify(settings))
    await cp(join(dirname(sourceRuntime), "providers.toml"), join(chatConfigs, "providers.toml"))
    const rootRegistry = join(rootConfigs, "model_protocol.json"), chatRegistry = join(chatConfigs, "model_protocol.json")
    await copyProtocol(resolve(root, protocolPath ?? join(rootTemplate, "model_protocol.json")), rootRegistry)
    await copyProtocol(resolve(root, protocolPath ?? (runtimePath
      ? join(dirname(sourceRuntime), "model_protocol.json") : join(chatTemplate, "model_protocol.json"))), chatRegistry)

    const token = randomBytes(32).toString("hex")
    const inherited = Object.fromEntries(Object.entries(baseEnv).filter(([key]) =>
      !key.startsWith("HH_ROOT_") && !key.startsWith("HH_CHAT_")
      && key !== "HH_RUNTIME_CONFIG_PATH" && key !== "ELECTRON_RUN_AS_NODE" && key !== "NODE_EXTRA_CA_CERTS"))
    const rootArgs = ["--installation", rootInstall, "--host", "127.0.0.1", "--port", "0",
      "--supervised", "true", "--runtime-config", rootRuntime, "--protocol-registry", rootRegistry,
      "--database-root", resolve(databaseRoot), "--catalog-db", resolve(databaseRoot, "catalog.sqlite")]
    if (tls) rootArgs.push("--tls-cert", resolve(tls.cert), "--tls-key", resolve(tls.key))
    rootProcess = start(rootEntry, rootArgs, rootInstall, { ...inherited, HH_ROOT_API_TOKEN: token },
      "root_control_ready", url => {
        const address = new URL(url)
        return address.protocol === (tls ? "https:" : "http:") && address.hostname === "127.0.0.1"
          && !!address.port && address.pathname === "/" && !address.search && !address.hash
      })
    const rootOrigin = await rootProcess.ready
    const chatEnv = { ...inherited,
      ...Object.fromEntries(Object.entries(processEnv).filter(([key]) => key.startsWith("HH_CHAT_"))),
      HH_ROOT_API_TOKEN: token, HH_CHAT_APP_ROOT: chatInstall, HH_CHAT_HTTP_PORT: "0",
      HH_CHAT_INITIAL_REPOSITORY: resolve(repository), HH_CHAT_WORKSPACE_ROOT: resolve(workspaceRoot),
      HH_CHAT_RUNTIME_PATH: chatRuntime, HH_CHAT_PROTOCOL_PATH: chatRegistry,
      HH_CHAT_NATIVE_EXECUTABLE: native, HH_CHAT_RENDERER_ASSETS: resolve(root, "plugins/chat-workspace/dist/desktop"),
      HH_CHAT_MCP_CONFIG_PATH: resolve(mcpConfigPath ?? join(chatConfigs, "mcp.toml")),
      ...(tls ? { NODE_EXTRA_CA_CERTS: resolve(tls.cert) } : {}),
    }
    delete chatEnv.HH_CHAT_HOST_GRANT
    chatProcess = start(chatEntry, ["--root-url", rootOrigin], chatInstall, chatEnv,
      "chat_control_ready", url => /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/v1\/models$/.test(url))
    const chatModelUrl = await Promise.race([chatProcess.ready,
      rootProcess.exit.then(result => { throw Error("Root exited before Chat readiness: " + json(result)) })])
    return { chatModelUrl, close }
  } catch (cause) {
    await close()
    throw cause
  }
}
