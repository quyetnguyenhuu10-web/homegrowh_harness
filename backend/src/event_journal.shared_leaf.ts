/** @shared-leaf-reason: The backend runtime and independent test HTTP owner
 * require one stable journal binding with identical persisted epoch semantics.
 * @shared-leaf-alternatives: A Public-to-Public import would couple independent
 * bootstraps; duplicating the epoch/serialization policy would fork identity.
 * The Public runtime injects the independent SQLite journal factory. */
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { isAbsolute, join, resolve } from "node:path"
import type { BackendEventJournalPort } from "./event_journal.contract.js"

type Scope = Readonly<{
  direction: "backend_to_gateway"
  streamId: string
  streamEpoch: string
}>
type StoredEvent = Readonly<{
  sequence: string; messageId: string; bodyJson: string; bodyHash: string
}>
type JournalPort = Readonly<{
  outgoingHead(scope: Scope): string
  appendOutgoing(scope: Scope, messageId: string, bodyJson: string): StoredEvent
  replayOutgoing(scope: Scope, after: string, limit: number): Readonly<{
    events: readonly StoredEvent[]
    headSequence: string
    nextSequence: string
    hasMore: boolean
  }>
  close(): void
}>

const EPOCH_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const STREAM_ID = "chat-workspace"

/**
 * One authoritative *backend-local* event stream, scoped to the trusted
 * SQLite root. This is not a cross-user stream ACL; only the server process
 * may consume its tokenized loopback replay endpoint.
 *
 * The independent @hh/sequence-journal owns durable outgoing sequencing.
 * A separate persistent epoch distinguishes a replaced/deleted database
 * from an earlier instance, without resetting SSE IDs across process restart.
 */
export function openBackendEventJournal(databaseRoot: string,
  dependencies: { openSequenceJournal(file: string): JournalPort }): BackendEventJournalPort {
  if (typeof databaseRoot !== "string" || !isAbsolute(databaseRoot)
    || databaseRoot.includes("\0"))
    throw new TypeError("Backend event journal requires an absolute trusted database root")
  const root = resolve(databaseRoot)
  mkdirSync(root, { recursive: true })
  const epochPath = join(root, "chat-workspace-event-stream.epoch")
  const databaseFile = join(root, "chat-workspace-events.sqlite")
  const hasEpoch = existsSync(epochPath)
  const hasJournal = existsSync(databaseFile)
  if (hasEpoch !== hasJournal)
    throw new Error("Backend event SQLite journal and stream epoch must be recovered together")
  if (!hasEpoch) {
    try {
      writeFileSync(epochPath, randomUUID() + "\n", { flag: "wx", mode: 0o600 })
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "EEXIST") throw cause
    }
  }
  const streamEpoch = readFileSync(epochPath, "utf8").trim()
  if (!EPOCH_PATTERN.test(streamEpoch))
    throw new Error("Backend event stream epoch metadata is corrupt")
  const streamId = STREAM_ID
  const scope = {
    direction: "backend_to_gateway" as const,
    streamId,
    streamEpoch,
  }
  const journal = dependencies.openSequenceJournal(databaseFile)
  // Fail during startup if the DB was copied without its epoch file or an
  // unrelated epoch already owns the same stream. Never silently reset IDs.
  try {
    journal.replayOutgoing(scope, "0", 1)
  } catch (cause) {
    journal.close()
    throw cause
  }
  return {
    streamId,
    streamEpoch,
    head: () => journal.outgoingHead(scope),
    append(event) {
      // Preserve the exact legacy SSE JSON representation, including bigint
      // values, as the only immutable durable body for live and replay reads.
      const bodyJson = JSON.stringify(event, (_key, value: unknown) =>
        typeof value === "bigint"
          ? (value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString())
          : value)
      if (typeof bodyJson !== "string")
        throw new TypeError("Backend event must serialize to a JSON value")
      const record = journal.appendOutgoing(scope, randomUUID(), bodyJson)
      return {
        sequence: record.sequence, messageId: record.messageId,
        bodyJson: record.bodyJson, bodyHash: record.bodyHash,
      }
    },
    replay(afterSequence, limit) {
      const result = journal.replayOutgoing(scope, afterSequence, limit)
      return {
        headSequence: result.headSequence,
        nextSequence: result.nextSequence,
        hasMore: result.hasMore,
        events: result.events.map(({ sequence, messageId, bodyJson, bodyHash }) =>
          ({ sequence, messageId, bodyJson, bodyHash })),
      }
    },
    close: () => journal.close(),
  }
}
