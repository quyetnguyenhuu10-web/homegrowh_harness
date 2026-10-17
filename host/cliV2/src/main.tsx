import { spawn, type ChildProcess } from "node:child_process"
import { randomUUID } from "node:crypto"
import { dirname, resolve } from "node:path"
import { normalize_error } from "../../../package/error_contract/error.mjs"
import { readArgs } from "./cli-args.js"
import { hostError } from "./error.js"
import { createAccessApi } from "./lib/access-api.js"
import { createConversationApi } from "./lib/conversation-api.js"
import { createCredentialApi } from "./lib/credential-api.js"
import { createDatabaseApi } from "./lib/database-api.js"
import { createModelApi } from "./lib/model-api.js"
import {
  startPluginHubService, createRemotePluginRegistry,
  useRemotePluginRegistry, type RemotePluginRegistry,
} from "./lib/plugin-hub-client.js"
import { createChatOrchestrator } from "./package/chat-orchestrator.js"
import { formatHostError } from "./package/format-error.js"
import { createHostChatRenderBuffer } from "./package/host-ui-buffers.js"
import { prepareSessionRunner } from "./package/session-runner.js"
import { createTerminalBridge } from "./package/terminal-bridge.js"
import { createTerminalToolStream } from "./package/terminal-tool-stream.public.js"
import { HubChannel } from "./package/hub-channel.js"
import { createUiHubOutbound } from "./package/ui-hub-outbound.js"

async function setupCredentials(credentials: Array<{ signature: string; rawApiKey: Buffer }>): Promise<void> {
  if (!credentials.length) return
  const credentialApi = await createCredentialApi()
  try {
    for (const credential of credentials) {
      const result = await credentialApi.set(credential.signature, credential.rawApiKey)
      if (result.type !== "success") throw result
    }
  } finally {
    for (const credential of credentials) credential.rawApiKey.fill(0)
    credentials.length = 0
  }
}

function launchTui(hub: HubChannel, conversationId: string): {
  process: ChildProcess
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>
} {
  const entry = resolve(import.meta.dir, "../../../plugins/tui/src/host_cli_runtime.tsx")
  // The TUI owns the chat renderer and its UI buffers. The Host does not import
  // a UI module: the only bootstrap information is the Hub locator and ID.
  const child = spawn(process.execPath, ["--preload", "@opentui/solid/preload", entry], {
    cwd: resolve(import.meta.dir, ".."),
    env: {
      ...process.env,
      HH_TUI_HUB_ENDPOINT: hub.endpoint,
      HH_TUI_HUB_EXECUTABLE: hub.executable,
      HH_TUI_CONVERSATION_ID: conversationId,
    },
    // Preserve the child's actual error outside the alternate screen.
    // An inherited stderr can be erased by OpenTUI before Host sees it.
    stdio: ["inherit", "inherit", "pipe"],
    windowsHide: false,
  })
  let stderr = ""
  child.stderr?.on("data", (data: Buffer) => {
    stderr = (stderr + data.toString("utf8")).slice(-65536)
  })
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>((done, reject) => {
    child.once("error", reject)
    // 'close' fires after the child's stderr pipe has drained. 'exit' alone
    // could lose the last and most informative failure lines.
    child.once("close", (code, signal) => done({ code, signal, stderr }))
  })
  return { process: child, exited }
}

async function boot(): Promise<void> {
  let requestShutdown!: () => void
  const shutdownRequested = new Promise<void>(complete => { requestShutdown = complete })
  // On Windows Ctrl+C reaches the Host and TUI. Keep Bun alive long enough
  // to shut down the conversation's Terminal Runtime before job_owner
  // closes the kill-on-close Job Object.
  const onShutdownSignal = (): void => { requestShutdown() }
  process.on("SIGINT", onShutdownSignal)
  process.on("SIGTERM", onShutdownSignal)
  try {
    await runHost(shutdownRequested)
  } finally {
    process.off("SIGINT", onShutdownSignal)
    process.off("SIGTERM", onShutdownSignal)
  }
}

async function runHost(shutdownRequested: Promise<void>): Promise<void> {
  const args = readArgs(Bun.argv.slice(2))
  await setupCredentials(args.credentials)
  const runtimePath = resolve(import.meta.dir, "../../../configs/runtimev2.toml")
  const settings = Bun.TOML.parse(await Bun.file(runtimePath).text()) as {
    runtime: { session_runtime_executable: { path: string } }
  }
  const executable = resolve(dirname(runtimePath), settings.runtime.session_runtime_executable.path)
  const endpoint = process.platform === "win32"
    ? `\\\\.\\pipe\\hh-host-${randomUUID()}`
    : `/tmp/hh-host-${randomUUID()}.sock`
  const hub = await HubChannel.own(endpoint, executable)
  let pluginService: Awaited<ReturnType<typeof startPluginHubService>> | undefined
  let plugins: RemotePluginRegistry | undefined
  let tui: ReturnType<typeof launchTui> | undefined
  let databaseApi: Awaited<ReturnType<typeof createDatabaseApi>> | undefined
  let terminalBridge: ReturnType<typeof createTerminalBridge> | undefined
  let terminalToolStream: ReturnType<typeof createTerminalToolStream> | undefined
  let orchestrator: ReturnType<typeof createChatOrchestrator> | undefined
  let publisher: ReturnType<typeof createUiHubOutbound> | undefined
  const cleanup = async (): Promise<void> => {
    publisher?.stop()
    terminalBridge?.stop()
    orchestrator?.stopHubRouting()
    // Native daemon kills the conversation's PTYs and removes their logs.
    let terminalCleanupError: unknown
    try { await terminalBridge?.shutdown() }
    catch (error) { terminalCleanupError = error }
    await terminalToolStream?.close()
    if (tui && tui.process.exitCode === null) tui.process.kill()
    try {
      await databaseApi?.close?.()
    } finally {
      plugins?.close()
      try { await pluginService?.close() } finally { hub.close() }
    }
    if (terminalCleanupError !== undefined) throw terminalCleanupError
  }
  try {
    // PluginRegistry and plugin modules are owned by a separate process.
    // Host only speaks the addressed RPC protocol over Message Hub.
    pluginService = await startPluginHubService(hub)
    plugins = await createRemotePluginRegistry(hub)
    useRemotePluginRegistry(plugins)
    const accessApi = createAccessApi()
    const defaultAccess = args.conversation === "new" ? await accessApi.defaultAccess() : undefined
    ;[databaseApi] = await Promise.all([createDatabaseApi(hub), prepareSessionRunner(hub)])
    const conversationApi = await createConversationApi(
      args.workspace, args.conversation, defaultAccess, databaseApi,
    )
    const conversationId = conversationApi.currentConversation().conversation_id
    const modelApi = await createModelApi()
    const [models, activeModel, accessOptions] = await Promise.all([
      modelApi.listModels(), modelApi.activeModel(), accessApi.listAccess(),
    ])
    if (!models.length) throw hostError("boot", "configuration_error", "No models are configured")

    const storedNetwork = conversationApi.currentConversation().repository?.network_access
    const activeAccessId = accessOptions.find(option => option.network_access === storedNetwork)?.id
      ?? accessOptions.find(option => option.network_access === "none")?.id
      ?? accessOptions[0]?.id

    // Host maintains its own projection solely for DB refresh comparisons.
    // UI-owned buffers are created inside the child, not exposed to Host.
    const renderBuffer = createHostChatRenderBuffer()
    terminalToolStream = createTerminalToolStream({
      database: databaseApi,
      location: () => {
        const current = conversationApi.currentConversation()
        return { directory: current.db_path, file: current.db_file }
      },
      renderBuffer,
      onError: cause => renderBuffer.push({
        type: "error_banner", summary: "Terminal stream persistence failed",
        raw: formatHostError(cause), status: "error",
      }),
    })
    terminalBridge = createTerminalBridge({
      ownerId: conversationId,
      workspace: args.workspace,
      runtimePath,
      conversationDbPath: conversationApi.currentConversation().db_path,
      networkAccess: () => conversationApi.currentConversation().repository?.network_access ?? "none",
      onCommandFrame: frame => terminalToolStream?.onFrame(frame),
      onError: cause => renderBuffer.push({
        type: "error_banner", summary: "Terminal connection error",
        raw: formatHostError(cause), status: "error",
      }),
    })
    orchestrator = createChatOrchestrator({
      workspace: args.workspace,
      conversation: conversationApi,
      database: databaseApi,
      modelApi,
      models,
      activeModelId: activeModel.model_id,
      accessOptions,
      renderBuffer,
      hub: { hub, conversationId },
    })
    await orchestrator.activateHub()

    publisher = createUiHubOutbound(hub, conversationId, cause => {
      // The UI transport itself failed. Publishing its failure back into that
      // same channel would recursively create an unbounded failure loop.
      process.stderr.write(`TUI transport error: ${formatHostError(cause)}\n`)
    })
    await publisher.activate()
    publisher.publishRender(renderBuffer)
    publisher.publishActivity(orchestrator.activityBuffer)
    publisher.publishContext(orchestrator.contextUsageBuffer)

    tui = launchTui(hub, conversationId)
    await Promise.race([
      publisher.awaitUiReady(),
      shutdownRequested,
      tui.exited.then(exit => { throw hostError("boot_tui", "dependency_error",
        "TUI exited before registering its Message Hub addresses",
        [{ exit_code: exit.code, signal: exit.signal }],
        exit.stderr ? [hostError("tui_child", "dependency_error", "TUI startup diagnostic",
          [{ stderr: exit.stderr }], [], "tui")] : []) }),
    ])
    await publisher.publishInit({
      models,
      activeModelId: activeModel.model_id,
      accessOptions,
      activeAccessId,
      placeholder: "Nhập message...",
    })

    await orchestrator.restoreLatest()
    terminalBridge.start()
    const exit = await Promise.race([
      tui.exited,
      shutdownRequested.then(() => ({ code: 0, signal: null, stderr: "" })),
    ])
    if (exit.code !== 0) throw hostError("tui_exit", "dependency_error",
      "TUI process exited unexpectedly",
      [{ exit_code: exit.code, signal: exit.signal }],
      exit.stderr ? [hostError("tui_child", "dependency_error", "TUI process diagnostic",
        [{ stderr: exit.stderr }], [], "tui")] : [])
  } finally { await cleanup() }
}

try {
  await boot()
} catch (error) {
  const failure = normalize_error(error, { source: "host_cli", operation: "boot" })
  // No Host renderer exists by design. The TUI process owns the terminal UI.
  process.stderr.write(`${formatHostError(failure)}\n`)
  process.exitCode = 1
}
