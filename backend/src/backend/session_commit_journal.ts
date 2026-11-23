import { createHash, randomUUID } from "node:crypto"
import { open, mkdir, readdir, readFile, link, unlink } from "node:fs/promises"
import { deserialize } from "node:v8"
import { join } from "node:path"
import { decodeJournal, encodeJournal, isPortableJournal } from "./session_journal_codec.shared_leaf.js"
import type { SessionCommitJournal } from "./session_commit_journal.contract.js";


/** Crash-recoverable write-ahead receipt for the complete native EOF batch.
 * SQLite is still written once per Session and never from streaming callbacks.
 * The spool is not a second transcript database: it is removed after DB ACK.
 */
export type { SessionCommitJournal } from "./session_commit_journal.contract.js";
/** The dispatcher Public entry supplies canonical normalization. The durable
 * journal is a filesystem leaf and never imports error runtime policy. */
type JournalFailure = {
  source: string; operation: string; type: string; message: string
  data: unknown[]; causes: JournalFailure[]
}
type NormalizeJournalFailure = (cause: unknown, context: {
  source: string; operation: string; data: unknown[]
}) => JournalFailure
const FOLDER = ".pending-session-commits"
const nameFor = (runId: string) =>
  createHash("sha256").update(runId).digest("hex") + ".session"
export const journalPath = (directory: string, runId: string) =>
  join(directory, FOLDER, nameFor(runId))

/** fsync payload BEFORE atomic publication. A crash may leave only a harmless
 * temporary file; never treat an incomplete temp write as a recoverable batch. */
export async function writeSessionJournal(directory: string, record: SessionCommitJournal,
  normalizeError: NormalizeJournalFailure): Promise<void> {
  const dir = join(directory, FOLDER)
  await mkdir(dir, { recursive: true })
  const final = journalPath(directory, record.runId)
  const temp = join(dir, `.${randomUUID()}.tmp`)
  const bytes = encodeJournal(record)
  // Validate the fsynced readback before publication below. Decoding this
  // in-memory copy as well would traverse the entire EOF batch twice; it
  // provides no additional proof about the bytes actually stored on disk.
  const failures: JournalFailure[] = []
  const capture = (cause: unknown, operation: string, path: string) => {
    failures.push(normalizeError(cause, { source: "desktop_dispatcher", operation, data: [{ path }] }))
  }
  const handle = await open(temp, "wx", 0o600)
  try {
    await handle.writeFile(bytes)
    await handle.sync()
  } catch (cause) { capture(cause, "write_session_journal", temp) }
  try { await handle.close() }
  catch (cause) { capture(cause, "close_session_journal", temp) }
  if (!failures.length) {
    try {
      // Never overwrite an older receipt; publish only the verified/fsynced bytes.
      decodeJournal(await readFile(temp))
      await link(temp, final)
    } catch (cause) { capture(cause, "publish_session_journal", final) }
  }
  try { await unlink(temp) }
  catch (cause) { capture(cause, "cleanup_session_journal", temp) }
  if (!failures.length) {
    // Windows cannot open directories for fsync using this API. This is an
    // explicit platform limitation, not a catch-all exemption for I/O errors.
    let directoryHandle: Awaited<ReturnType<typeof open>> | undefined
    try { directoryHandle = await open(dir, "r") }
    catch (cause) {
      const code = typeof cause === "object" && cause !== null && "code" in cause ? cause.code : null
      if (!(process.platform === "win32" && (code === "EPERM" || code === "EISDIR")))
        capture(cause, "open_journal_directory", dir)
    }
    if (directoryHandle) {
      try { await directoryHandle.sync() }
      catch (cause) {
        // On Windows, opening a directory for reading can succeed while
        // FlushFileBuffers on that directory handle returns EPERM/EISDIR.
        // The journal file itself was already fsynced and published via link.
        // Only exempt this precise unsupported Win32 directory fsync;
        // preserve all other IO failures and independent cleanup causes.
        const native = typeof cause === "object" && cause !== null ? cause as NodeJS.ErrnoException : null
        if (!(process.platform === "win32" && native?.syscall === "fsync"
          && (native.code === "EPERM" || native.code === "EISDIR")))
          capture(cause, "sync_journal_directory", dir)
      }
      try { await directoryHandle.close() }
      catch (cause) { capture(cause, "close_journal_directory", dir) }
    }
  }
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw {
    source: "desktop_dispatcher", operation: "write_session_journal", type: "dependency_error",
    message: "Session journal persistence or cleanup failed", data: [{ path: final }], causes: failures,
  } satisfies JournalFailure
}

export async function readSessionJournals(directory: string, owner: string,
  onInvalid?: (error: unknown, filename: string) => void): Promise<SessionCommitJournal[]> {
  const dir = join(directory, FOLDER)
  let names: string[]
  try { names = await readdir(dir) }
  catch (cause) {
    if (typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT") return []
    throw cause
  }
  const records: SessionCommitJournal[] = []
  for (const name of names.sort()) {
    if (!/^[a-f0-9]{64}\.session$/.test(name)) continue
    try {
      const file = join(dir, name)
      const bytes = await readFile(file)
      // Legacy Bun/Node V8 streams are deliberately never rewritten/deleted
      // if unreadable. Try their originating runtime, then report preservation
      // of the original to the caller.
      const decoded: unknown = isPortableJournal(bytes) ? decodeJournal(bytes) : deserialize(bytes)
      if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) throw Error("Invalid pending Session journal")
      const item = decoded as SessionCommitJournal
      if (item.version !== 1 || item.owner !== owner || typeof item.runId !== "string"
        || !Number.isSafeInteger(item.createdAtMs) || item.createdAtMs < 0
        || nameFor(item.runId) !== name || !Array.isArray(item.events) || !Array.isArray(item.terminalFrames))
        throw Error(`Invalid or mismatched Session journal: ${name}`)
      records.push(item)
    } catch (cause) {
      if (!onInvalid) throw cause
      // Preserve an unreadable batch for investigation; do not let it prevent
      // healthy sessions from being replayed.
      onInvalid(cause, name)
    }
  }
  // Across a restart, reapply Session batches in completion order, not in
  // lexicographic SHA256 filename order (which would scramble transcript rows).
  return records.sort((a, b) => a.createdAtMs - b.createdAtMs || a.runId.localeCompare(b.runId))
}

export async function removeSessionJournal(directory: string, runId: string): Promise<void> {
  try { await unlink(journalPath(directory, runId)) }
  catch (cause) {
    if (typeof cause === "object" && cause !== null && "code" in cause && cause.code === "ENOENT") return
    throw cause
  }
}

/** The Root DB owner is the sole source of durable Session receipt I/O.
 * The presentation package receives no persistence implementation. */
export const rootSessionJournal = {
  write: writeSessionJournal,
  read: readSessionJournals,
  remove: removeSessionJournal,
}
