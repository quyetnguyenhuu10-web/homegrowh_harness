/** @jsxImportSource @opentui/solid */

import { resolve } from "node:path"
import { hostError } from "./error.js"
import { createTerminalDisplayBuffer, TerminalWorkspace } from "../../../plugins/tui/src/terminal/index.js"

import {
  createCliRenderer,
  createChatContainer,
  createChatRenderBuffer,
  createErrorBanner,
  ErrorBanner,
  render,
} from "../../../plugins/tui/src/index.js"
import { createAccessApi } from "./lib/access-api.js"
import { createConversationApi } from "./lib/conversation-api.js"
import { createCredentialApi } from "./lib/credential-api.js"
import { createDatabaseApi } from "./lib/database-api.js"
import { createModelApi } from "./lib/model-api.js"
import { createChatOrchestrator } from "./package/chat-orchestrator.js"
import { formatHostError } from "./package/format-error.js"
import { prepareSessionRunner } from "./package/session-runner.js"
import { createTerminalBridge } from "./package/terminal-bridge.js"

type CliArgs = {
  workspace: string
  conversation: string
  credentials: Array<{ signature: string; rawApiKey: Buffer }>
}

async function setupCredentials(
  credentials: Array<{ signature: string; rawApiKey: Buffer }>,
): Promise<void> {
  if (credentials.length === 0) return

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

function parseCredentials(value: string): Array<{ signature: string; rawApiKey: Buffer }> {
  return value
    .split(";")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .map((entry) => {
      const separator = entry.indexOf(",")
      if (separator <= 0 || separator === entry.length - 1) {
        throw hostError("parse_credentials", "validation_error",
          "--credentials entries must use <apikey signature>,<api key raw>;",
        )
      }
      const signature = entry.slice(0, separator).trim()
      const rawApiKeyText = entry.slice(separator + 1).trim()
      if (signature.length === 0 || rawApiKeyText.length === 0) {
        throw hostError("parse_credentials", "validation_error",
          "--credentials entries must use <apikey signature>,<api key raw>;",
        )
      }
      return { signature, rawApiKey: Buffer.from(rawApiKeyText, "utf8") }
    })
}

function readArgs(argv: string[]): CliArgs {
  let workspace: string | undefined
  let conversation: string | undefined
  const credentials: Array<{ signature: string; rawApiKey: Buffer }> = []

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!

    if (argument === "--workspace" || argument === "-w") {
      const value = argv[index + 1]
      if (!value || value.startsWith("-")) throw hostError("parse_args", "validation_error", `${argument} requires a path`)
      workspace = resolve(value)
      index += 1
      continue
    }
    if (argument.startsWith("--workspace=")) {
      const value = argument.slice("--workspace=".length)
      if (!value) throw hostError("parse_args", "validation_error", "--workspace requires a path")
      workspace = resolve(value)
      continue
    }

    if (argument === "--conversation" || argument === "-c") {
      const value = argv[index + 1]
      if (!value || value.startsWith("-")) throw hostError("parse_args", "validation_error", `${argument} requires new or a conversation id`)
      conversation = value
      index += 1
      continue
    }
    if (argument.startsWith("--conversation=")) {
      const value = argument.slice("--conversation=".length)
      if (!value) throw hostError("parse_args", "validation_error", "--conversation requires new or a conversation id")
      conversation = value
      continue
    }

    if (argument === "--credentials") {
      const value = argv[index + 1]
      if (!value || value.startsWith("-")) {
        throw hostError("parse_args", "validation_error", "--credentials requires <apikey signature>,<api key raw>;")
      }
      credentials.push(...parseCredentials(value))
      index += 1
      continue
    }
    if (argument.startsWith("--credentials=")) {
      const value = argument.slice("--credentials=".length)
      if (!value) {
        throw hostError("parse_args", "validation_error", "--credentials requires <apikey signature>,<api key raw>;")
      }
      credentials.push(...parseCredentials(value))
      continue
    }
  }

  if (!workspace || !conversation) {
    throw hostError("parse_args", "validation_error",
      "Usage: bun run start -- --workspace <path> --conversation <new|conversation_id>",
    )
  }

  return { workspace, conversation, credentials }
}

async function boot(): Promise<void> {
  const args = readArgs(Bun.argv.slice(2))
  await setupCredentials(args.credentials)

  const accessApi = createAccessApi()
  const defaultAccess = args.conversation === "new"
    ? await accessApi.defaultAccess()
    : undefined
  const [databaseApi] = await Promise.all([
    createDatabaseApi(),
    prepareSessionRunner(),
  ])
  const conversationApi = await createConversationApi(
    args.workspace,
    args.conversation,
    defaultAccess,
    databaseApi,
  )
  const modelApi = await createModelApi()

  const [models, activeModel, accessOptions] = await Promise.all([
    modelApi.listModels(),
    modelApi.activeModel(),
    accessApi.listAccess(),
  ])
  if (models.length === 0) throw hostError("boot", "configuration_error", "No models are configured")

  // The selection is persisted in repo.json. ChatContainer only displays the
  // options and pushes its selected ID into the input buffer on Send.
  const storedNetwork = conversationApi.currentConversation().repository?.network_access
  const repositoryAccess = accessOptions.find((option) => option.network_access === storedNetwork)?.id
    ?? accessOptions.find((option) => option.network_access === "none")?.id
    ?? accessOptions[0]?.id

  const renderBuffer = createChatRenderBuffer()
  const terminalDisplayBuffer = createTerminalDisplayBuffer()
  const terminalBridge = createTerminalBridge({
    ownerId: conversationApi.currentConversation().conversation_id,
    workspace: args.workspace,
    runtimePath: resolve(import.meta.dir, "../../../configs/runtimev2.toml"),
    networkAccess: () => conversationApi.currentConversation().repository?.network_access ?? "none",
    displayBuffer: terminalDisplayBuffer,
    onError: error => renderBuffer.push({
      type: "error_banner",
      summary: "Terminal connection error",
      raw: formatHostError(error),
      status: "error",
    }),
  })
  const orchestrator = createChatOrchestrator({
    workspace: args.workspace,
    conversation: conversationApi,
    database: databaseApi,
    modelApi,
    models,
    activeModelId: activeModel.model_id,
    accessOptions,
    renderBuffer,
  })
  await orchestrator.restoreLatest()

  const renderer = await createCliRenderer({
    targetFps: 30,
    gatherStats: false,
    exitOnCtrlC: true,
    clearOnShutdown: true,
    useMouse: true,
    backgroundColor: "#0b0d10",
    openConsoleOnError: false,
  })
  renderer.on("destroy", () => terminalBridge.stop())

  await render(
    () => TerminalWorkspace({
      displayBuffer: terminalDisplayBuffer,
      requestBuffer: terminalBridge.requestBuffer,
      chat: createChatContainer({
        renderBuffer,
        inputBuffer: orchestrator.inputBuffer,
        requestBuffer: orchestrator.requestBuffer,
        activityBuffer: orchestrator.activityBuffer,
        placeholder: "Nhập message...",
        menuData: {
          models,
          activeModelId: activeModel.model_id,
          accessOptions,
          activeAccessId: repositoryAccess,
          contextUsageBuffer: orchestrator.contextUsageBuffer,
        },
      }),
    }),
    renderer,
  )
  terminalBridge.start()
}

try {
  await boot()
} catch (error) {
  // Startup has no active conversation yet. Keep diagnostics inside a terminal
  // view instead of printing raw exceptions over an OpenTUI screen or exiting.
  try {
    const banner = createErrorBanner()
    const details = error as { message?: unknown } | null
    const summary = typeof details?.message === "string" ? details.message : "Host initialization failed"
    const renderer = await createCliRenderer({
      targetFps: 30,
      exitOnCtrlC: true,
      clearOnShutdown: true,
      useMouse: true,
      backgroundColor: "#0b0d10",
      openConsoleOnError: false,
      onDestroy: () => banner.dispose(),
    })
    await render(() => (
      <box width="100%" height="100%" backgroundColor="#0b0d10"
        flexDirection="column" padding={2}>
        <text fg="#f0f1f2">Host CLI could not initialize.</text>
        <text fg="#ff7f90" wrapMode="word">{summary}</text>
        <text fg="#777d87">Review the error, correct the startup configuration, then restart. Ctrl+C to close.</text>
        <ErrorBanner banner={banner} />
      </box>
    ), renderer)
    banner.show(summary, formatHostError(error), "error")
  } catch (displayError) {
    // Only when the terminal renderer itself cannot initialize is terminal
    // output unavoidable; there is no UI to disrupt at that point.
    process.stderr.write(`${formatHostError(displayError)}\n`)
  }
}
