import { isAbsolute, resolve } from "node:path"
import { normalize_error } from "@hh/error-contract"
import { error, object, type Access } from "../protocol.js"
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
export async function acquireAccess(file: string, workspace: string, choice: Access, executable: string) {
  const locked = await lockFile(file, executable)
  try {
    const document = repository(await locked.read(), workspace)
    const repo = document.repository
    if (repo.access !== choice.id || repo.network_access !== choice.network_access
      || repo.filesystem_access !== choice.filesystem_access)
      throw error("acquire_access", "Permission changed before the native lock was acquired")
    document.repository = { ...repo, access: "pending" }
    await locked.write(`${JSON.stringify(document, null, 2)}\n`)
    return { network_access: choice.network_access, close: () => locked.close() }
  } catch (cause) { await withCleanup(locked, () => Promise.reject(cause)); throw cause }
}
