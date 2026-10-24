import { readFile } from "node:fs/promises"
import { normalize_error, type HHError } from "../../../../../../package/error_contract/error.mjs"
import { isJsonObject } from "./json-object.js"
import { installedRuntimeConfig } from "./runtime-install.js"

export type NetworkAccess = "none" | "internet_client"
export type AccessOption = {
  id: string
  filesystem_access: "read_only" | "read_write"
  network_access: NetworkAccess
  description: string
}

export type AccessApi = {
  listAccess(): Promise<AccessOption[]>
  defaultAccess(): Promise<AccessOption>
  setErrorHandler(handler: (error: unknown) => void): void
}

export const RUNTIME_V2 = installedRuntimeConfig()

function invalidNetworkOptions(message: string, path: string): HHError {
  return {
    source: "cli_access", operation: "read_network_options",
    type: "configuration_error", message,
    data: [{ path, field: "permissions.network_access" }], causes: [],
  }
}

/** This TOML array is an allow-list, never the selected permission. */
export async function readNetworkAccessOptions(runtimePath = RUNTIME_V2): Promise<NetworkAccess[]> {
  const parsed: unknown = Bun.TOML.parse(await readFile(runtimePath, "utf8"))
  if (!isJsonObject(parsed) || parsed.version !== 2)
    throw invalidNetworkOptions("runtimev2 version must be 2", runtimePath)
  const values = isJsonObject(parsed.permissions) ? parsed.permissions.network_access : undefined
  if (!Array.isArray(values) || values.length === 0) {
    throw invalidNetworkOptions("Network access options must be a nonempty array", runtimePath)
  }
  const found = new Set<NetworkAccess>()
  for (const value of values) {
    if (value !== "none" && value !== "internet_client")
      throw invalidNetworkOptions("Network access must be none or internet_client", runtimePath)
    if (found.has(value))
      throw invalidNetworkOptions("Duplicate network access option", runtimePath)
    found.add(value)
  }
  return [...found]
}

export function createAccessApi(): AccessApi {
  let handler: ((error: unknown) => void) | null = null
  const run = async <T>(work: () => Promise<T>): Promise<T> => {
    try { return await work() }
    catch (cause) {
      const error = normalize_error(cause, { source: "cli_access", operation: "list_access" })
      handler?.(error)
      throw error
    }
  }
  const options = async (): Promise<AccessOption[]> => {
    const values = await readNetworkAccessOptions()
    return values.map((network) => ({
      id: network,
      filesystem_access: "read_write",
      network_access: network,
      description: network === "none"
        ? "Native PSEC — không có mạng"
        : "Native PSEC — cho phép kết nối Internet đầu ra",
    }))
  }
  return {
    async listAccess() { return run(options) },
    async defaultAccess() {
      return run(async () => {
        const all = await options()
        // Default to no network when available; otherwise use the first
        // explicitly configured policy. Never invent an unlisted permission.
        const selected = all.find((value) => value.network_access === "none") ?? all[0]
        if (!selected) throw invalidNetworkOptions("No configured network access options", RUNTIME_V2)
        return selected
      })
    },
    setErrorHandler(listener) { handler = listener },
  }
}
