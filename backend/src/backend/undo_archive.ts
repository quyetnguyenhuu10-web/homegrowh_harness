/** Authenticated identity-scoped export of pre-split Undo manifests.
 * Root owns its historical archive, but never executes Undo or interprets
 * the archived edits. There is no caller-controlled filesystem path. */
import { lstat, readFile } from "node:fs/promises"
import { join } from "node:path"

const MAX_ARCHIVE_BYTES = 12 * 1024 * 1024
const fail = (message: string) => ({
  source: "backend", operation: "file_changes_archive", type: "validation_error",
  message, data: [], causes: [],
})
const safeSendPath = (sendId: string): string[] => {
  const tool = /^tool-send:([a-f0-9]{64})$/.exec(sendId)
  if (tool) return ["tool-send", tool[1]!]
  if (/^[A-Za-z0-9_-]{1,160}$/.test(sendId)) return [sendId]
  throw fail("Invalid historical Undo Send identity")
}
const readRegularJson = async (path: string, budget: { remaining: number }): Promise<unknown> => {
  const info = await lstat(path)
  if (!info.isFile() || info.size < 1 || info.size > budget.remaining)
    throw fail("Historical Undo archive is not a bounded regular file")
  budget.remaining -= info.size
  return JSON.parse(await readFile(path, "utf8")) as unknown
}
const checkDirectories = async (paths: string[]): Promise<void> => {
  for (const path of paths) {
    const info = await lstat(path)
    if (!info.isDirectory() || info.isSymbolicLink())
      throw fail("Historical Undo archive directory is not a real directory")
  }
}

export async function readRootUndoArchive(directory: string, conversationId: string,
  sendId: string): Promise<unknown | null> {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/.test(conversationId))
    throw fail("Invalid historical conversation identity")
  const parts = safeSendPath(sendId)
  const parent = join(directory, "undo")
  const budget = { remaining: MAX_ARCHIVE_BYTES }
  const manifestPath = join(parent, ...parts, "manifest.json")
  let manifest: unknown
  try {
    await checkDirectories([directory, parent,
      ...parts.map((_, index) => join(parent, ...parts.slice(0, index + 1)))])
    manifest = await readRegularJson(manifestPath, budget)
  }
  catch (cause) {
    if (cause && typeof cause === "object" && "code" in cause && cause.code === "ENOENT") return null
    throw cause
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)
    || (manifest as Record<string, unknown>).conversationId !== conversationId
    || (manifest as Record<string, unknown>).sendId !== sendId)
    throw fail("Historical Undo manifest does not match conversation and Send")
  const undo = (manifest as Record<string, unknown>).undo
  if (!undo || typeof undo !== "object" || Array.isArray(undo)
    || ((undo as Record<string, unknown>).attempts !== undefined
      && !Array.isArray((undo as Record<string, unknown>).attempts)))
    throw fail("Historical Undo manifest has invalid attempt history")
  const attempts = (undo as { attempts?: unknown[] }).attempts ?? []
  if (attempts.length > 200)
    throw fail("Historical Undo archive exceeds bounded attempt history")
  const history: unknown[] = []
  for (const item of attempts) {
    if (!item || typeof item !== "object" || Array.isArray(item)
      || typeof (item as { id?: unknown }).id !== "string"
      || !/^[A-Za-z0-9_-]{1,160}$/.test((item as { id: string }).id))
      throw fail("Historical Undo attempt ID is invalid")
    const attemptId = (item as { id: string }).id
    await checkDirectories([join(parent, ...parts, "history"),
      join(parent, ...parts, "history", attemptId)])
    history.push(await readRegularJson(join(parent, ...parts, "history", attemptId,
      "state.json"), budget))
  }
  return { manifest, history }
}
