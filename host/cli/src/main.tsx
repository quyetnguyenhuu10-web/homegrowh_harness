/** @jsxImportSource @opentui/solid */

import { createCliRenderer } from "@opentui/core"
import { render } from "@opentui/solid"
import { basename, resolve } from "node:path"

import { Home } from "./app.js"
import { HarnessRuntime } from "./runtime.js"
import { theme } from "./theme.js"

type CliArgs = { workspace?: string; conversation?: string; apiKey?: string }

function readArgs(argv: string[]): CliArgs {
  const result: CliArgs = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--workspace" || arg === "-w") {
      const value = argv[index + 1]
      if (!value || value.startsWith("-")) {
        throw new Error(`${arg} requires a path`)
      }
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

    if (arg === "--apikey" || arg === "--api-key" || arg === "-k") {
      const value = argv[index + 1]
      if (!value || value.startsWith("-")) throw new Error(`${arg} requires an API key`)
      result.apiKey = value
      index += 1
      continue
    }

    if (arg.startsWith("--apikey=")) {
      const value = arg.slice("--apikey=".length)
      if (!value) throw new Error("--apikey requires an API key")
      result.apiKey = value
      continue
    }

    if (arg.startsWith("--api-key=")) {
      const value = arg.slice("--api-key=".length)
      if (!value) throw new Error("--api-key requires an API key")
      result.apiKey = value
    }
  }
  return result
}

const args = readArgs(Bun.argv.slice(2))
if (!args.workspace || !args.conversation || !args.apiKey) {
  console.error("Usage: bun src/main.tsx --workspace <path> (--conversation <new|id> | --resume <id>) --apikey <key>")
  process.exit(2)
}

const workspace = args.workspace
const harness = await HarnessRuntime.open(workspace, args.conversation, args.apiKey)
const workspaceName = basename(workspace)

const renderer = await createCliRenderer({
  externalOutputMode: "passthrough",
  targetFps: 30,
  gatherStats: false,
  exitOnCtrlC: false,
  clearOnShutdown: true,
  useKittyKeyboard: {},
  autoFocus: false,
  useMouse: true,
  openConsoleOnError: false,
  backgroundColor: theme.background,
})

renderer.setTerminalTitle(`Homegrowh Harness · ${workspaceName}`)

await render(() => <Home harness={harness} />, renderer)
