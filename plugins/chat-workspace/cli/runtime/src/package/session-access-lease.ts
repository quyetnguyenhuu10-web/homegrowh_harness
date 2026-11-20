import { readFile } from "node:fs/promises"
import { parse } from "smol-toml"
import type { hostError } from "../error.shared_leaf.js"
import { setTimeout as delay } from "node:timers/promises"
import { validateNetworkAccessOptions } from "../lib/network-options.shared_leaf.js";
import { isJsonObject } from "../lib/json-object.shared_leaf.js"
import type { NetworkAccessLease, NetworkLockPort } from "./session-access-lease.contract.js";


type Repository = {
  access: string
  network_access: string
}

type HHError = ReturnType<typeof hostError>

export type { NetworkAccessLease } from "./session-access-lease.contract.js";

function failure(operation: string, type: string, message: string, path: string,
  field = "repository.network_access"): HHError {
  return {
    source: "cli_v2_access", operation, type, message,
    data: [{ path, field }], causes: [],
  }
}

function repository(value: unknown, path: string): Repository {
  if (!isJsonObject(value)) {
    throw failure("acquire_access", "state_error", "repo.json must contain a repository object", path)
  }
  if (typeof value.access !== "string" || typeof value.network_access !== "string") {
    throw failure("acquire_access", "state_error", "repo.json access and network_access must be strings", path)
  }
  return { access: value.access, network_access: value.network_access }
}

/** V1-style exclusive repo.json lease; the selected permission never comes from TOML. */
export async function acquireNetworkAccess(
  repoJsonPath: string, runtimePath: string,
  normalizeError: (cause: unknown, context: { source: string; operation: string }) => HHError,
  lockPort: NetworkLockPort,
): Promise<NetworkAccessLease> {
  const config: unknown = parse(await readFile(runtimePath, "utf8"))
  const allowed = new Set(validateNetworkAccessOptions(config, runtimePath))
  // A crashed owner can leave access=pending on disk. Never poll that state
  // forever: test ownership with the native file lock and recover only when
  // no other process owns it. A live registration keeps the lock held.
  const deadline = Date.now() + 15000
  for (;;) {
    let file: Awaited<ReturnType<NetworkLockPort["open"]>>
    try { file = await lockPort.open(repoJsonPath) }
    catch (cause) {
      if (!lockPort.isContention(cause)) throw cause
      if (Date.now() >= deadline) throw failure("acquire_access", "timeout",
        "Timed out waiting for the repository access lock", repoJsonPath)
      await delay(25)
      continue
    }
    try {
      const root: unknown = JSON.parse(await file.read())
      if (!isJsonObject(root))
        throw failure("acquire_access", "state_error", "repo.json root must be an object", repoJsonPath)
      const document = root
      const selected = repository(document.repository, repoJsonPath)
      if (selected.access === "pending") {
        if (selected.network_access !== "none" && selected.network_access !== "internet_client"
          || !allowed.has(selected.network_access)) {
          throw failure("acquire_access", "state_error",
            "Orphaned pending access has no valid network policy to restore", repoJsonPath)
        }
        // After acquiring the exclusive native lock, a pending state has no
        // owner left. Restore only the immutable network selection and retain
        // the existing filesystem policy; never upgrade permissions.
        document.repository = {
          ...(isJsonObject(document.repository) ? document.repository : {}),
          access: selected.network_access,
        }
        await file.write(`${JSON.stringify(document, null, 2)}\n`)
        await file.commit()
      }
      const restored = repository(document.repository, repoJsonPath)
      // For native V2, access ID and network permission are the same.
      // This prevents stale V1 ACL labels or inconsistent repo.json content
      // from granting an unintended network privilege.
      if (restored.access !== restored.network_access
        || (restored.network_access !== "none" && restored.network_access !== "internet_client")
        || !allowed.has(restored.network_access)) {
        throw failure("acquire_access", "permission_denied",
          "repo.json network permission is not a configured native V2 access choice", repoJsonPath)
      }
      document.repository = {
        ...(isJsonObject(document.repository) ? document.repository : {}),
        access: "pending",
      }
      await file.write(`${JSON.stringify(document, null, 2)}\n`)
      // file.close() rolls back pending to the snapshot captured at open.
      return { network_access: restored.network_access,
        close: () => file.close() }
    } catch (cause) {
      try { await file.close() }
      catch (cleanup) {
        throw {
          ...failure("acquire_access", "cleanup_error", "Failed to release repo.json lock after access error", repoJsonPath),
          causes: [
            normalizeError(cause, { source: "cli_v2_access", operation: "acquire_access" }),
            normalizeError(cleanup, { source: "cli_v2_access", operation: "release_access" }),
          ],
        } satisfies HHError
      }
      throw cause
    }
  }
}
