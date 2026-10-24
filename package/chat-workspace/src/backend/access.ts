import { readFile } from "node:fs/promises"
import { isAbsolute, resolve } from "node:path"
import { normalize_error } from "@hh/error-contract"
import { error, object, filesystemModes, type Access, type FilesystemMode } from "../protocol.public.js"
import { lockFile, type LockedFile } from "./file_lock.js"

/** Caller holds this native repo.json handle from before register until close.
 * Permission is an explicit user choice; it is committed BEFORE the Session
 * verifies it. Pending is provisional and rolls back on close/normal EOF.
 */
export async function saveAccess(file: string, workspace: string, choice: Access, executable: string): Promise<void> {
  const locked = await lockFile(file, executable)
  await withCleanup(locked, async () => {
    const document = repository(await locked.read(), workspace)
    document.repository = { ...document.repository, access: choice.id,
      filesystem_access: choice.filesystem_access, network_access: choice.network_access }
    await locked.write(`${JSON.stringify(document, null, 2)}\n`)
    await locked.commit()
  })
}
/** The native lease temporarily marks access=pending; its committed network
 * fields still identify the permission until the owner closes the lease.
 * Never default a malformed or unknown persisted permission to "none". */
export async function readAccess(file: string, workspace: string, choices: readonly Access[]): Promise<Access> {
  const document = repository(await readFile(file, "utf8"), workspace)
  const saved = document.repository
  const selection = choices.find(choice => choice.network_access === saved.network_access
    && choice.filesystem_access === saved.filesystem_access
    && (saved.access === "pending" || choice.id === saved.access))
  if (!selection) throw error("read_access", "Persisted repository permission is invalid", [
    { file, access: saved.access, network_access: saved.network_access, filesystem_access: saved.filesystem_access },
  ])
  return selection
}
/** Filesystem policy is orthogonal to the legacy network-specific access ID.
 * Existing repo.json files default to workspace_rw_deny, never auto-grant.
 */
export async function readFilesystemMode(file: string, workspace: string): Promise<FilesystemMode> {
  const saved: unknown = repository(await readFile(file, "utf8"), workspace).repository.filesystem_mode
  if (saved === undefined) return "workspace_rw_deny"
  if (typeof saved === "string" && (filesystemModes as readonly string[]).includes(saved))
    return saved as FilesystemMode
  throw error("read_filesystem_mode", "Invalid saved filesystem mode", [{ file }])
}
export async function saveFilesystemMode(file: string, workspace: string, mode: FilesystemMode,
  executable: string): Promise<void> {
  if (!(filesystemModes as readonly string[]).includes(mode))
    throw error("set_filesystem_mode", "Unknown filesystem mode")
  const locked = await lockFile(file, executable)
  await withCleanup(locked, async () => {
    const document = repository(await locked.read(), workspace)
    document.repository = { ...document.repository, filesystem_mode: mode }
    await locked.write(`${JSON.stringify(document, null, 2)}\n`)
    await locked.commit()
  })
}

/** Independent host-loopback permission. Legacy conversations start denied. */
export async function readHostLoopback(file: string, workspace: string): Promise<boolean> {
  const saved: unknown = repository(await readFile(file, "utf8"), workspace).repository.host_loopback
  if (saved === undefined) return false
  if (typeof saved === "boolean") return saved
  throw error("read_host_loopback", "Invalid saved localhost permission", [{ file }])
}

export async function saveHostLoopback(file: string, workspace: string, enabled: boolean,
  executable: string): Promise<void> {
  if (typeof enabled !== "boolean") throw error("set_host_loopback", "Invalid localhost permission")
  const locked = await lockFile(file, executable)
  await withCleanup(locked, async () => {
    const document = repository(await locked.read(), workspace)
    document.repository = { ...document.repository, host_loopback: enabled }
    await locked.write(`${JSON.stringify(document, null, 2)}\n`)
    await locked.commit()
  })
}
function repository(text: string, workspace: string) {
  const value: unknown = JSON.parse(text)
  if (!object(value) || !object(value.repository) || typeof value.repository.path !== "string"
    || !isAbsolute(value.repository.path)
    || resolve(value.repository.path).toLowerCase() !== resolve(workspace).toLowerCase())
    throw error("access", "Repository identity does not match this conversation")
  return { ...value, repository: value.repository }
}
async function withCleanup(file: LockedFile, work: () => Promise<void>) {
  let failed: unknown
  try { await work() } catch (cause) { failed = cause }
  try { await file.close() }
  catch (cause) { throw { ...error("access", "Failed to release native file lock"), causes: [
    ...(failed === undefined ? [] : [normalize_error(failed, { source: "desktop", operation: "access" })]),
    normalize_error(cause, { source: "desktop", operation: "release_access" }),
  ] } }
  if (failed !== undefined) throw failed
}
export async function acquireAccess(file: string, workspace: string, choice: Access, executable: string,
  expectedHostLoopback = false) {
  const locked = await lockFile(file, executable)
  try {
    const document = repository(await locked.read(), workspace)
    const repo = document.repository
    if (repo.access !== choice.id || repo.network_access !== choice.network_access
      || repo.filesystem_access !== choice.filesystem_access
      || (repo.host_loopback === undefined ? false : repo.host_loopback) !== expectedHostLoopback)
      throw error("acquire_access", "Permission changed before the native lock was acquired")
    document.repository = { ...repo, access: "pending" }
    await locked.write(`${JSON.stringify(document, null, 2)}\n`)
    return { network_access: choice.network_access, host_loopback: expectedHostLoopback,
      close: () => locked.close() }
  } catch (cause) { await withCleanup(locked, () => Promise.reject(cause)); throw cause }
}
