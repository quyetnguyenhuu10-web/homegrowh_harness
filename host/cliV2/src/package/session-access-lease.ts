import { readFile } from "node:fs/promises"
import { normalize_error, type HHError } from "@hh/plugin-loader"
import { readNetworkAccessOptions, type NetworkAccess } from "../lib/access-api.js"
import { isFileLockContention, lockFile, type LockedFile } from "../lib/file-lock-api.js"

type Repository = {
  access: string
  network_access: string
}

export type NetworkAccessLease = {
  network_access: NetworkAccess
  close(): Promise<void>
}

function failure(operation: string, type: string, message: string, path: string): HHError {
  return {
    source: "cli_v2_access", operation, type, message,
    data: [{ path, field: "repository.network_access" }], causes: [],
  }
}

function repository(value: unknown, path: string): Repository {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw failure("acquire_access", "state_error", "repo.json must contain a repository object", path)
  }
  const item = value as Record<string, unknown>
  if (typeof item.access !== "string" || typeof item.network_access !== "string") {
    throw failure("acquire_access", "state_error", "repo.json access and network_access must be strings", path)
  }
  return { access: item.access, network_access: item.network_access }
}

async function pending(path: string): Promise<boolean> {
  // The writer keeps an OS file handle; this read is only a wait hint.
  // All authoritative validation happens after obtaining the native lock.
  const content = await readFile(path, "utf8")
  let root: unknown
  try { root = JSON.parse(content) }
  catch (cause) {
    if (cause instanceof SyntaxError) return false
    throw cause
  }
  if (typeof root !== "object" || root === null || Array.isArray(root)) return false
  const item = (root as Record<string, unknown>).repository
  return typeof item === "object" && item !== null && !Array.isArray(item)
    && (item as Record<string, unknown>).access === "pending"
}

/** V1-style exclusive repo.json lease; the selected permission never comes from TOML. */
export async function acquireNetworkAccess(
  repoJsonPath: string, runtimePath: string,
): Promise<NetworkAccessLease> {
  const allowed = new Set(await readNetworkAccessOptions(runtimePath))
  for (;;) {
    if (await pending(repoJsonPath)) {
      await Bun.sleep(25)
      continue
    }
    let file: LockedFile
    try { file = await lockFile(repoJsonPath) }
    catch (cause) {
      if (!isFileLockContention(cause)) throw cause
      await Bun.sleep(25)
      continue
    }
    try {
      const root = JSON.parse(await file.read()) as unknown
      if (typeof root !== "object" || root === null || Array.isArray(root))
        throw failure("acquire_access", "state_error", "repo.json root must be an object", repoJsonPath)
      const document = root as Record<string, unknown>
      const selected = repository(document.repository, repoJsonPath)
      if (selected.access === "pending") {
        await file.close()
        await Bun.sleep(25)
        continue
      }
      // For native V2, access ID and network permission are the same.
      // This prevents stale V1 ACL labels or inconsistent repo.json content
      // from granting an unintended network privilege.
      if (selected.access !== selected.network_access
        || (selected.network_access !== "none" && selected.network_access !== "internet_client")
        || !allowed.has(selected.network_access)) {
        throw failure("acquire_access", "permission_denied",
          "repo.json network permission is not a configured native V2 access choice", repoJsonPath)
      }
      document.repository = { ...(document.repository as object), access: "pending" }
      await file.write(`${JSON.stringify(document, null, 2)}\n`)
      // file.close() rolls back pending to the snapshot captured at open.
      return { network_access: selected.network_access, close: () => file.close() }
    } catch (cause) {
      try { await file.close() }
      catch (cleanup) {
        throw {
          ...failure("acquire_access", "cleanup_error", "Failed to release repo.json lock after access error", repoJsonPath),
          causes: [
            normalize_error(cause, { source: "cli_v2_access", operation: "acquire_access" }),
            normalize_error(cleanup, { source: "cli_v2_access", operation: "release_access" }),
          ],
        } satisfies HHError
      }
      throw cause
    }
  }
}
