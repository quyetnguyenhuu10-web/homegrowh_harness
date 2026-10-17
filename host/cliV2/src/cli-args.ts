import { resolve } from "node:path"
import { hostError } from "./error.js"

export type CliArgs = {
  workspace: string
  conversation: string
  credentials: Array<{ signature: string; rawApiKey: Buffer }>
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

export function readArgs(argv: string[]): CliArgs {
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

