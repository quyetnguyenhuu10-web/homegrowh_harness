import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const cliDirectory = dirname(fileURLToPath(import.meta.url))
const repositoryRoot = resolve(cliDirectory, "../../../..")

export const runtimeConfigPath = resolve(repositoryRoot, "configs/runtime.toml")
export const sessionManifest = resolve(repositoryRoot, "plugins/session-api/plugin.json")
export const databaseManifest = resolve(repositoryRoot, "plugins/database/plugin.json")
export const conversationsManifest = resolve(repositoryRoot, "plugins/state_conversations/plugin.json")
export const databaseFile = "conversation.db"
