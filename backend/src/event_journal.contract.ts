/**
 * Backend-authored stream receipt; no client-supplied priority or authority.
 * The SQLite owner persists the original serialized event before SSE delivery.
 */
export type BackendEventRecord = Readonly<{
  sequence: string
  messageId: string
  bodyJson: string
  bodyHash: string
}>

export type BackendEventReplay = Readonly<{
  events: readonly BackendEventRecord[]
  headSequence: string
  nextSequence: string
  hasMore: boolean
}>

export type BackendEventJournalPort = Readonly<{
  streamId: string
  streamEpoch: string
  head(): string
  append(event: unknown): BackendEventRecord
  replay(afterSequence: string, limit: number): BackendEventReplay
  close(): void
}>
