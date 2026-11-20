import { readFile } from "node:fs/promises"
import { parse } from "smol-toml"
import { installedRuntimeConfig } from "./runtime-install.shared_leaf.js"
import { invalidNetworkOptions, validateNetworkAccessOptions } from "./network-options.shared_leaf.js"
import type { NetworkAccess } from "./access-api.contract.js"
import type { AccessOption, AccessApi } from "./access-api.contract.js";


export type { NetworkAccess } from "./access-api.contract.js";
export type { AccessOption } from "./access-api.contract.js";

export type { AccessApi } from "./access-api.contract.js";

export const RUNTIME_V2 = installedRuntimeConfig()

/** This TOML array is an allow-list, never the selected permission. */
export async function readNetworkAccessOptions(runtimePath = RUNTIME_V2): Promise<NetworkAccess[]> {
  const parsed: unknown = parse(await readFile(runtimePath, "utf8"))
  return validateNetworkAccessOptions(parsed, runtimePath)
}

export function createAccessApi(normalize_error: (cause: unknown, context: { source: string; operation: string }) => unknown): AccessApi {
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
