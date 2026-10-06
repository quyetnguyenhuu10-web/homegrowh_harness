/** @jsxImportSource @opentui/solid */

import { createCliRenderer } from "@opentui/core"
import { render } from "@opentui/solid"
import { resolve } from "node:path"

import { createChatApi } from "./chat-api.js"
import { createSessionApi } from "./domain/session.js"
import { Home } from "./app.js"
import { createAccessApi } from "./lib/access-api.js"
import { createConversationApi } from "./lib/conversation-api.js"
import { createCredentialApi } from "./lib/credential-api.js"
import { createDatabaseApi } from "./lib/database-api.js"
import { createMenuApi } from "./lib/menu-api.js"
import { createModelApi } from "./lib/model-api.js"
import { createSessionConfigApi } from "./lib/session-config-api.js"
import { createSendApi } from "./send-api.js"
import { installExitShortcut } from "./exit-shortcut.js"
import { bannerError, bannerNotice, StatusBanner } from "./error-banner.js"
import { hostError } from "./support.js"
import { publishNotice } from "./notice-bus.js"

type CliArgs = { workspace?: string; conversation?: string }

function readArgs(argv: string[]): CliArgs {
  const result: CliArgs = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--workspace" || arg === "-w") {
      const value = argv[index + 1]
      if (!value || value.startsWith("-")) throw new Error(`${arg} requires a path`)
      result.workspace = resolve(value)
      index += 1
      continue
    }

    if (arg.startsWith("--workspace=")) {
      const value = arg.slice("--workspace=".length)
      if (!value) throw new Error("--workspace requires a path")
      result.workspace = resolve(value)
      continue
    }

    if (arg === "--conversation" || arg === "-c") {
      const value = argv[index + 1]
      if (!value || value.startsWith("-")) throw new Error(`${arg} requires new or a conversation id`)
      result.conversation = value === "new chat" ? "new" : value
      index += 1
      continue
    }

    if (arg.startsWith("--conversation=")) {
      const value = arg.slice("--conversation=".length)
      if (!value) throw new Error("--conversation requires new or a conversation id")
      result.conversation = value === "new chat" ? "new" : value
      continue
    }

    if (arg === "--resume") {
      const value = argv[index + 1]
      if (!value || value.startsWith("-")) throw new Error("--resume requires a conversation id")
      result.conversation = value
      index += 1
      continue
    }

    if (arg.startsWith("--resume=")) {
      const value = arg.slice("--resume=".length)
      if (!value) throw new Error("--resume requires a conversation id")
      result.conversation = value
      continue
    }

  }
  return result
}

const renderer = await createCliRenderer({
  externalOutputMode: "passthrough",
  targetFps: 30,
  gatherStats: false,
  exitOnCtrlC: false,
  clearOnShutdown: true,
  useMouse: true,
  openConsoleOnError: false,
  backgroundColor: "#0b0d10",
})

;(renderer as unknown as { handleError: (error: unknown) => void }).handleError = publishNotice

async function showStartupError(cause: unknown) {
  const notice = bannerNotice(bannerError(cause), 1)
  const close = async () => { renderer.destroy() }
  installExitShortcut(renderer.keyInput, close)
  process.once("SIGINT", () => { void close() })
  await render(() => (
    <box width="100%" height="100%" alignItems="center" justifyContent="center">
      <StatusBanner notice={notice} width={Math.max(44, Math.min(100, renderer.width - 6))} copied={false} onCopy={() => {}} />
    </box>
  ), renderer)
}

async function boot() {
  try {
    const args = readArgs(Bun.argv.slice(2))
    if (!args.workspace || !args.conversation) {
      await showStartupError(hostError(
        "host_cli",
        "startup",
        "validation_error",
        "Thiếu tham số khởi động: --workspace và --conversation/--resume.",
        [{ usage: "bun src/main.tsx --workspace <path> (--conversation <new|id> | --resume <id>)" }],
      ))
      return
    }

    const access = createAccessApi()
    const defaultAccess = args.conversation === "new" ? await access.defaultAccess() : undefined
    const model = await createModelApi()
    await model.activeModel()
    const credential = await createCredentialApi()
    const conversation = await createConversationApi(args.workspace, args.conversation, defaultAccess)
    const database = await createDatabaseApi()
    const menu = createMenuApi()
    const sessionConfig = createSessionConfigApi()
    const send = createSendApi(conversation, database, model, sessionConfig)
    const chat = createChatApi(conversation, database, send, await createSessionApi())
    await chat.workspace.latest()

    let exiting: Promise<void> | undefined
    const exitCleanly = () => exiting ??= (async () => {
      const clean = await chat.shutdown()
      if (clean) renderer.destroy()
    })().finally(() => { exiting = undefined })

    process.once("SIGINT", () => { void exitCleanly() })
    installExitShortcut(renderer.keyInput, exitCleanly)

    await render(() => <Home
      access={access}
      conversation={conversation}
      credential={credential}
      menu={menu}
      model={model}
      send={send}
      chat={chat}
    />, renderer)
  } catch (cause) {
    await showStartupError(cause)
  }
}

await boot()
