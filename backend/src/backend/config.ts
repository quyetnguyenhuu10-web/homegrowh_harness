import { readFile } from "node:fs/promises"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { parse } from "smol-toml"
import type { HHError } from "@hh/error-contract"
import type { RootConfig } from "./config.contract.js"

export type { RootConfig } from "./config.contract.js"
/** Protocol validators are composed by the owning Public entrypoint. Config
 * never loads another owner's runtime API during filesystem validation. */
export type ConfigValidation = {
  error(operation: string, message: string, data?: unknown[]): HHError
  object(value: unknown): value is Record<string, unknown>
}
type RootConfigInput = { root: string; runtimePath?: string; databaseRoot?: string;
  backendConfigPath?: string; catalogDbPath?: string }

export async function readRootConfig(input: RootConfigInput, validation: ConfigValidation): Promise<RootConfig> {
  const { error, object } = validation
  const root = resolve(input.root)
  const runtimePath = resolve(input.runtimePath ?? `${root}/configs/runtimev2.toml`)
  const backendConfigPath = resolve(input.backendConfigPath ?? join(root, "configs/backend.toml"))
  // The root backend owns its own TOML. Explicit test launchers may override
  // its storage paths without reading the installed configuration.
  let databaseRoot = input.databaseRoot
  let catalogDbPath = input.catalogDbPath
  if (databaseRoot === undefined) {
    const storage = parse(await readFile(backendConfigPath, "utf8")).storage
    if (!object(storage) || typeof storage.conversation_root !== "string" || !storage.conversation_root.trim()
      || typeof storage.catalog_db !== "string" || !storage.catalog_db.trim())
      throw error("configuration", "backend.toml requires conversation_root and catalog_db")
    const fromConfig = (value: string) => isAbsolute(value) ? resolve(value) : resolve(dirname(backendConfigPath), value)
    databaseRoot = databaseRoot ?? fromConfig(storage.conversation_root)
    catalogDbPath = catalogDbPath ?? fromConfig(storage.catalog_db)
  }
  const selectedDatabaseRoot = resolve(databaseRoot!)
  catalogDbPath = resolve(catalogDbPath ?? join(selectedDatabaseRoot, "catalog.sqlite"))
  const runtime = parse(await readFile(runtimePath, "utf8")).runtime
  if (!object(runtime) || !object(runtime.session_runtime_executable)
    || typeof runtime.session_runtime_executable.path !== "string") throw error("configuration", "Missing native runtime locator")
  const nativeExecutable = resolve(dirname(runtimePath), runtime.session_runtime_executable.path)

  return { root, runtimePath, backendConfigPath, databaseRoot: selectedDatabaseRoot, catalogDbPath,
    protocolPath: resolve(root, "configs/model_protocol.json"), nativeExecutable }
}

/** Resolve an explicit protocol ID; endpoint URLs never select protocol or vendor. */
export function tokenProfile(registry: unknown, protocolId: string,
  validation: ConfigValidation): { vendor: string; endpoint: string } {
  const { error, object } = validation
  if (!object(registry) || !object(registry.protocols))
    throw error("token_profile", "Invalid protocol registry")
  const protocol = registry.protocols[protocolId]
  if (!object(protocol) || typeof protocol.transport_provider !== "string" || !object(protocol.request)
    || typeof protocol.request.endpoint !== "string") throw error("token_profile", "Unknown or invalid protocol ID",
      [{ protocolId }])
  return { vendor: protocol.transport_provider, endpoint: protocol.request.endpoint }
}

