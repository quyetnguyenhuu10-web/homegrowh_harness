/** Only the test harness launches these processes. It configures Chat with a
 * known Root origin, and reads just Chat's local listener address for Desktop. */
import { randomBytes } from "node:crypto"
import { spawn } from "node:child_process"
import { createServer } from "node:net"
import { once } from "node:events"
import { resolve } from "node:path"

async function availablePort() {
  const listener = createServer()
  listener.listen(0, "127.0.0.1")
  await once(listener, "listening")
  const { port } = listener.address()
  await new Promise(done => listener.close(done))
  return port
}

export async function startIndependentBackendFixture({ root, repository, databaseRoot, workspaceRoot,
  runtimePath, protocolPath, mcpConfigPath, providerOrigins = [],
  executable = process.execPath, electronAsNode = false,
  rootEntry = "backend/dist/main.mjs",
  chatEntry = "plugins/chat-workspace/dist/backend/workspace_service.mjs",
  processEnv = {}, tls }) {
  // HTTPS fixtures retain a per-run Root bearer credential. Local HTTP is
  // explicitly loopback-only and needs no user-managed token.
  const token = tls ? randomBytes(32).toString("hex") : undefined
  const rootPort = await availablePort()
  const rootOrigin = (tls ? "https" : "http") + "://127.0.0.1:" + rootPort
  const baseEnv = { ...process.env, ...processEnv }
  if (electronAsNode) baseEnv.ELECTRON_RUN_AS_NODE = "1"
  else delete baseEnv.ELECTRON_RUN_AS_NODE
  delete baseEnv.HH_CHAT_HOST_GRANT
  delete baseEnv.HH_ROOT_API_TOKEN
  delete baseEnv.HH_ROOT_STOP_ON_STDIN_EOF
  delete baseEnv.HH_CHAT_STOP_ON_STDIN_EOF
  delete baseEnv.HH_ROOT_TLS_CERT
  delete baseEnv.HH_ROOT_TLS_KEY
  const create = (file, args, env) => spawn(executable, [resolve(root, file), ...args], {
    cwd: root, env: { ...baseEnv, ...env }, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  })
  const rootProcess = create(rootEntry, [], {
    HH_ROOT_INSTALLATION: root, HH_ROOT_DATABASE: databaseRoot,
    HH_ROOT_API_HOST: "127.0.0.1", HH_ROOT_API_PORT: String(rootPort),
    HH_ROOT_PROVIDER_ORIGINS: providerOrigins.join(","),
    ...(token ? { HH_ROOT_API_TOKEN: token } : {}),
    ...(runtimePath ? { HH_ROOT_NATIVE_CONFIG: runtimePath } : {}),
    ...(protocolPath ? { HH_ROOT_PROTOCOL_PATH: protocolPath } : {}),
    ...(tls ? { HH_ROOT_TLS_CERT: tls.cert, HH_ROOT_TLS_KEY: tls.key } : {}),
  })
  const chatProcess = create(chatEntry, ["--root-url", rootOrigin], {
    HH_CHAT_APP_ROOT: root, HH_CHAT_INITIAL_REPOSITORY: repository,
    HH_CHAT_WORKSPACE_ROOT: workspaceRoot,
    ...(token ? { HH_ROOT_API_TOKEN: token } : {}),
    HH_CHAT_HTTP_PORT: "0",
    ...(runtimePath ? { HH_CHAT_RUNTIME_PATH: runtimePath } : {}),
    ...(protocolPath ? { HH_CHAT_PROTOCOL_PATH: protocolPath } : {}),
    ...(mcpConfigPath ? { HH_CHAT_MCP_CONFIG_PATH: mcpConfigPath } : {}),
    ...(tls ? { NODE_EXTRA_CA_CERTS: tls.cert } : {}),
  })
  let rootErrors = "", chatErrors = ""
  rootProcess.stderr.on("data", data => { rootErrors = (rootErrors + String(data)).slice(-16000) })
  chatProcess.stderr.on("data", data => { chatErrors = (chatErrors + String(data)).slice(-16000) })
  rootProcess.stdout.resume()
  const waitForChatAddress = new Promise((done, reject) => {
    let lines = ""
    const fail = cause => { clearTimeout(deadline); reject(cause) }
    const deadline = setTimeout(() => fail(Error("Chat listener startup timed out: " + chatErrors)), 20000)
    rootProcess.once("error", fail)
    chatProcess.once("error", fail)
    rootProcess.once("exit", (code, signal) => fail(Error("Root exited: " + code + "/" + signal + ": " + rootErrors)))
    chatProcess.once("exit", (code, signal) => fail(Error("Chat exited: " + code + "/" + signal + ": " + chatErrors)))
    chatProcess.stdout.on("data", chunk => {
      lines += String(chunk)
      const end = lines.indexOf("\n")
      if (end === -1) return
      try {
        const address = JSON.parse(lines.slice(0, end))
        if (address.type !== "chat_control_ready"
          || !/^http:\/\/127\.0\.0\.1:\d+\/v1\/models$/.test(address.url))
          throw Error("Invalid local Chat listener address")
        clearTimeout(deadline)
        done(address.url)
      } catch (cause) { fail(cause) }
    })
  })
  const stop = async child => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const finished = once(child, "exit")
    const deadline = setTimeout(() => child.kill("SIGKILL"), 12000)
    child.kill("SIGTERM")
    try { await finished } finally { clearTimeout(deadline) }
  }
  const close = async () => {
    await stop(chatProcess)
    await stop(rootProcess)
  }
  try {
    const chatModelUrl = await waitForChatAddress
    return { chatModelUrl, close }
  } catch (cause) {
    await close()
    throw cause
  }
}
