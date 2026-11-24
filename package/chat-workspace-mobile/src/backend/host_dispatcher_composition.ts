import { createSessionPersistenceDispatcher, type DatabaseHandle } from "@hh/root-session-persistence"
import { createToolPresentationDispatcher, type ToolPresentationOptions,
  type TerminalInbox } from "@hh/tool-presentation-dispatcher"
import { rootSessionJournal } from "../../../session-persistence/src/session_commit_journal.js"
import { is_hh_error, normalize_error, type HHError } from "@hh/error-contract"

const conversationIdentity = /^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/
const base64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const fault = (message: string, data: unknown[] = []): HHError => ({
  source: "host_dispatcher", operation: "dispatch_terminal",
  type: "protocol_error", message, data, causes: [],
})

/** Validate the complete inbox receipt before either independent consumer
 * applies any prefix. Native frames are untrusted transport data even when
 * they arrive through the local inbox's typed interface. */
function validateTerminalBatch(owner: string, value: unknown): asserts value is {
  streamId: string; after: number; through: number;
  frames: { conversationId: string; terminalId: string;
    kind: "output" | "completed"; bytesBase64: string }[]
} {
  if (typeof owner !== "string" || !conversationIdentity.test(owner))
    throw fault("Invalid terminal conversation identity")
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw fault("Invalid terminal inbox batch")
  const batch = value as Record<string, unknown>
  if (typeof batch.streamId !== "string" || !batch.streamId
    || batch.streamId.length > 256 || !Number.isSafeInteger(batch.after)
    || (batch.after as number) < 0 || !Number.isSafeInteger(batch.through)
    || !Array.isArray(batch.frames)
    || batch.through !== (batch.after as number) + batch.frames.length)
    throw fault("Invalid terminal inbox cursor or stream")
  for (const [index, raw] of batch.frames.entries()) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw))
      throw fault("Malformed native terminal frame", [{ index }])
    const frame = raw as Record<string, unknown>
    if (frame.conversationId !== owner
      || typeof frame.terminalId !== "string" || !frame.terminalId.startsWith("term-")
      || frame.terminalId.length > 256 || /[\u0000-\u001f\u007f]/.test(frame.terminalId)
      || (frame.kind !== "output" && frame.kind !== "completed")
      || typeof frame.bytesBase64 !== "string" || !base64.test(frame.bytesBase64)
      || (frame.kind === "completed" && frame.bytesBase64.length !== 0))
      throw fault("Invalid or foreign native terminal frame", [{ owner, index }])
  }
}

/** Standalone legacy Mobile Host composes two distinct authorities. The Root
 * persistence dependency never parses tool UI; Chat's projection dependency
 * never writes SQLite, Journals, or terminal receipts. */
export function createHostDispatchers(options: {
  document: unknown
  database: DatabaseHandle
  protocolRegistryPath?: string
  locateConversation(owner: string): { directory: string; file: string }
  ui?: ToolPresentationOptions["ui"]
  onError?(error: HHError, owner?: string): void
  onPersistence?(owner: string, pending: number, failure: HHError | null): void
}) {
  const persistence = createSessionPersistenceDispatcher({
    database: options.database, journal: rootSessionJournal,
    locateConversation: options.locateConversation,
    protocolRegistryPath: options.protocolRegistryPath,
    onError: options.onError, onPersistence: options.onPersistence,
  })
  const presentation = createToolPresentationDispatcher({
    document: options.document, ui: options.ui, onError: options.onError,
  })
  const subscriptions = new Set<() => void>()
  const terminalLanes = new Map<string, Promise<void>>()
  let closed = false
  let closeTask: Promise<void> | undefined
  const reportTerminalError = (cause: unknown, owner: string) => {
    const original = is_hh_error(cause) ? cause
      : normalize_error(cause, { source: "host_dispatcher", operation: "dispatch_terminal" })
    try { options.onError?.(original, owner) } catch {
      // A diagnostic observer cannot cause an unhandled rejection.
    }
  }
  const dispatchTerminal = (owner: string, inbox: TerminalInbox): Promise<void> => {
    if (closed) return Promise.reject(fault("Dispatcher has already closed"))
    const task = (terminalLanes.get(owner) ?? Promise.resolve()).catch(() => {}).then(async () => {
      if (closed) throw fault("Dispatcher has already closed")
      const batch = await inbox.readBatch(owner)
      validateTerminalBatch(owner, batch)
      if (!batch.frames.length) return
      // Each consumer receives the same original bytes but owns its own copy.
      // Neither can mutate the other consumer's receipt or inbox state.
      await presentation.terminal(owner, structuredClone(batch))
      await persistence.dispatchTerminal(owner, {
        readBatch: async () => structuredClone(batch), ack: async () => {},
      })
      // Both consumers applied the exact same original frame before the
      // external cursor advances. A retry is safe if an ACK is lost.
      for (let cursor = batch.after + 1; cursor <= batch.through; cursor++)
        await inbox.ack(owner, cursor)
    })
    terminalLanes.set(owner, task)
    void task.finally(() => {
      if (terminalLanes.get(owner) === task) terminalLanes.delete(owner)
    }).catch(() => {})
    return task
  }
  return {
    sessionBuffer(owner: string, sendId: string) {
      if (closed) throw fault("Dispatcher has already closed")
      const durable = persistence.sessionBuffer(owner, sendId)
      const display = presentation.sessionBuffer(owner, sendId)
      return {
        ...durable,
        observeSessionEvent(listener: (event: Record<string, unknown>) => void) {
          // The observer runs before Root stages its immutable event queue.
          // Its presentation/notification work must never alter persistence.
          durable.observeSessionEvent(event => listener(structuredClone(event)))
        },
        push(...events: unknown[]) {
          // Snapshot before Root's live observer executes. External consumers
          // cannot alter which original event Chat projects.
          const displayEvents = structuredClone(events)
          const durableEvents = structuredClone(events)
          const cursor = durable.push(...durableEvents)
          display.push(...displayEvents)
          return cursor
        },
        markFailedUserMessage(inputId: string) {
          const changed = durable.markFailedUserMessage(inputId)
          display.markFailedUserMessage(inputId)
          return changed
        },
      }
    },
    sessionFinished: persistence.sessionFinished,
    checkpointSession: persistence.checkpointSession,
    flushSession: persistence.flushSession,
    flush: persistence.flush,
    recover: persistence.recover,
    dispatchTerminal,
    connectTerminal(inbox: TerminalInbox) {
      if (closed) throw fault("Dispatcher has already closed")
      if (!inbox.subscribe) throw fault("Terminal inbox has no subscription")
      const unsubscribe = inbox.subscribe(owner => {
        void dispatchTerminal(owner, inbox).catch(cause => reportTerminalError(cause, owner))
      })
      subscriptions.add(unsubscribe)
      return () => { unsubscribe(); subscriptions.delete(unsubscribe) }
    },
    // Root is the native terminal owner; UI projection alone grants no native
    // intervention permission if its row state ever diverges from Root.
    nativeCommands: persistence.nativeCommands,
    ownsActiveTerminalRun(owner: string, sendId: string, toolCallId: string, terminalId: string) {
      return persistence.ownsActiveTerminalRun(owner, sendId, toolCallId, terminalId)
        && presentation.ownsActiveTerminalRun(owner, sendId, toolCallId, terminalId)
    },
    rows: presentation.rows,
    refresh: presentation.refresh,
    errors: () => [...persistence.errors(), ...presentation.errors()],
    dispose() {
      if (closeTask) return closeTask
      closed = true
      for (const stop of subscriptions) stop()
      subscriptions.clear()
      closeTask = (async () => {
        await Promise.allSettled([...terminalLanes.values()])
        try { await persistence.dispose() }
        finally { await presentation.dispose() }
      })()
      return closeTask
    },
  }
}
