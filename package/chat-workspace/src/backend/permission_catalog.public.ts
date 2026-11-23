import { readFile } from "node:fs/promises"
import { parse } from "smol-toml"
import type { Access, ProtocolError } from "@hh/desktop-protocol/types"

type Validation = {
  error(operation: string, message: string, data?: unknown[]): ProtocolError
  object(value: unknown): value is Record<string, unknown>
}

/** Chat Workspace Backend defines the permission choices presented by
 * Composer. Read the existing runtimev2.toml without changing its schema;
 * Session still validates and enforces each committed permission. */
export async function readWorkspacePermissionOptions(runtimePath: string,
  { error, object }: Validation): Promise<Access[]> {
  const config = parse(await readFile(runtimePath, "utf8"))
  if (config.version !== 2 || !object(config.permissions)
    || !Array.isArray(config.permissions.network_access))
    throw error("configuration", "runtimev2 requires network_access choices")
  const networks = config.permissions.network_access
  const isNetwork = (value: unknown): value is "none" | "internet_client" =>
    value === "none" || value === "internet_client"
  if (!networks.length || new Set(networks).size !== networks.length || !networks.every(isNetwork))
    throw error("configuration", "Invalid network_access choices")
  return networks.map(network => ({ id: network, filesystem_access: "read_write",
    network_access: network === "none" ? "none" : "internet_client" }))
}
