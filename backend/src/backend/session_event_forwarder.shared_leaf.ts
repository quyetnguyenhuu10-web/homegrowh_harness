import type { CanonicalSessionEvent as SessionEvent } from "../server.contract.js"

/** @shared-leaf-reason: One process-neutral transport/buffer adapter shared by
 * the Root Host Public and its Send support unit; zero render/model/tool policy.
 * @shared-leaf-alternatives: Duplicating synchronous HTTP emission and barrier
 * accounting in Host and Send would diverge sequencing, failure and EOF logic.
 */
type TerminalFrame = {
  conversationId: string; terminalId: string
  kind: "output" | "completed"; bytesBase64: string
}
type TerminalInbox = {
  readBatch(owner: string): Promise<{
    streamId: string; after: number; through: number; frames: TerminalFrame[]
  }>
  ack(owner: string, cursor: number): Promise<void>
  subscribe?(listener: (owner: string) => void): () => void
}

/** Transport only. The separately running Chat Workspace Backend owns the
 * original Event Dispatcher, Token DSL and Tool Status DSL. Root owns Session,
 * its HTTP stream, and the native result return path; it never interprets a
 * tool's render payload here. */
export type PresentationTransport = {
  call(operation: string, args?: Record<string, unknown>): Promise<unknown>
}

type StreamPacket = {
  conversationId: string
  sendId: string
  event: SessionEvent
}

type BufferPort = {
  push(...events: unknown[]): number
  markFailedUserMessage(inputId: string): boolean
  observeSessionEvent(listener: (event: Record<string, unknown>) => void): void
}

const identity = (owner: string, sendId: string) => JSON.stringify([owner, sendId])

const failure = (operation: string, message: string) =>
  ({ source: "backend", operation, type: "protocol_error", message,
    data: [], causes: [] })

/** Existing SessionEvent objects cross the authenticated Root HTTP stream
 * untouched. Counters are stream delivery barriers, never EventPort fields.
 * Only the Workspace child can parse/project/persist these events. */
export function createSessionEventForwarder(input: {
  presentation: PresentationTransport
  publish(packet: StreamPacket): void
  report(cause: unknown, owner?: string): void
  /** The independent Chat service owns its SSE reader lifetime. Root only
   * drains its Native/DB owner and must not ask Chat to close its listener. */
  closePresentation?: boolean
}) {
  const buffers = new Map<string, {
    count: number
    observer?: (event: Record<string, unknown>) => void
    userId?: string
    modelResponded: boolean
    failedUser: boolean
    pending: Set<Promise<unknown>>
  }>()
  const subscriptions = new Set<() => void>()
  // Message Hub notifies on every frame. A later readBatch/RPC can finish
  // before an earlier one, so preserve ACK ordering per conversation exactly
  // as the original Event Dispatcher terminal lane does.
  const terminalLanes = new Map<string, Promise<void>>()
  let disposed = false
  const call = (name: string, args: Record<string, unknown> = {}) =>
    input.presentation.call("presentation." + name, args)
  const lookup = (owner: string, sendId: string) => {
    const id = identity(owner, sendId)
    let slot = buffers.get(id)
    if (!slot) {
      slot = { count: 0, modelResponded: false, failedUser: false,
        pending: new Set<Promise<unknown>>() }
      buffers.set(id, slot)
    }
    return slot
  }
  const buffer = (owner: string, sendId: string): BufferPort => {
    if (!owner || !sendId) throw failure("session_events", "Missing native conversation/Send owner")
    const slot = lookup(owner, sendId)
    return {
      push(...events) {
        if (disposed) throw failure("session_events", "Presentation transport is closed")
        for (const raw of events) {
          if (!raw || typeof raw !== "object"
            || typeof (raw as SessionEvent).type !== "string"
            || typeof (raw as SessionEvent).source !== "string")
            throw failure("session_events", "Invalid original Session event")
          const event = raw as SessionEvent
          // Preserve native source, type, EventPort identity and all data.
          input.publish({ conversationId: owner, sendId, event })
          slot.count++
          const data = event.data && typeof event.data === "object"
            && !Array.isArray(event.data) ? event.data as Record<string, unknown> : null
          if (event.source === "host_desktop" && event.type === "user_message"
            && data && typeof data.input_id === "string")
            slot.userId = data.input_id
          if (event.source === "sessions_v2" && event.type === "model_response_started")
            slot.modelResponded = true
          slot.observer?.(event as unknown as Record<string, unknown>)
        }
        return slot.count
      },
      markFailedUserMessage(inputId) {
        if (disposed || slot.failedUser || slot.modelResponded
          || slot.userId !== inputId) return false
        slot.failedUser = true
        const task = call("markFailedUserMessage",
          { conversationId: owner, sendId, inputId, through: slot.count })
        slot.pending.add(task)
        void task.catch(cause => input.report(cause, owner)).finally(() => slot.pending.delete(task))
        return true
      },
      observeSessionEvent(listener) {
        if (slot.observer) throw failure("session_events", "Session observer already registered")
        slot.observer = listener
      },
    }
  }
  const through = (owner: string, sendId: string) => lookup(owner, sendId).count
  const drain = async (owner: string, sendId: string) => {
    const slot = lookup(owner, sendId)
    const pending = await Promise.allSettled([...slot.pending])
    const failed = pending.find((item): item is PromiseRejectedResult => item.status === "rejected")
    if (failed) throw failed.reason
  }
  const terminal = (owner: string, inbox: TerminalInbox): Promise<void> => {
    const task = (terminalLanes.get(owner) ?? Promise.resolve()).catch(() => {})
      .then(async () => {
        const batch = await inbox.readBatch(owner)
        if (!batch.frames.length) return
        await call("terminal", { conversationId: owner, batch })
        for (let cursor = batch.after + 1; cursor <= batch.through; cursor++)
          await inbox.ack(owner, cursor)
      })
    terminalLanes.set(owner, task)
    void task.then(() => {
      if (terminalLanes.get(owner) === task) terminalLanes.delete(owner)
    }, () => {
      if (terminalLanes.get(owner) === task) terminalLanes.delete(owner)
    })
    return task
  }
  return {
    sessionBuffer: buffer,
    recover: async (owner: string): Promise<void> => {
      await call("recover", { conversationId: owner })
    },
    async checkpointSession(owner: string, sendId: string, options: { flush?: boolean } = {}) {
      await drain(owner, sendId)
      await call("checkpoint", { conversationId: owner, sendId,
        through: through(owner, sendId), flush: options.flush !== false })
    },
    async flushSession(owner: string, sendId: string): Promise<void> {
      await drain(owner, sendId)
      await call("flush", { conversationId: owner, sendId,
        through: through(owner, sendId) })
    },
    flush: async (owner: string): Promise<void> => {
      await call("flushOwner", { conversationId: owner })
    },
    async nativeCommands(owner: string, sendId: string): Promise<Array<{
      conversationId: string; terminalId: string
    }>> {
      const response = await call("nativeCommands", { conversationId: owner, sendId })
      if (!Array.isArray(response) || response.some(item => !item
        || typeof item !== "object" || typeof item.conversationId !== "string"
        || typeof item.terminalId !== "string"))
        throw failure("session_events", "Workspace returned invalid native command list")
      return response
    },
    async ownsActiveTerminalRun(owner: string, sendId: string, toolCallId: string,
      terminalId: string): Promise<boolean> {
      const response = await call("ownsActiveTerminalRun",
        { conversationId: owner, sendId, toolCallId, terminalId })
      if (typeof response !== "boolean")
        throw failure("session_events", "Workspace returned invalid TerminalRun ownership")
      return response
    },
    dispatchTerminal: terminal,
    connectTerminal(inbox: TerminalInbox) {
      if (!inbox.subscribe) throw failure("session_events", "Terminal inbox has no subscription")
      const stop = inbox.subscribe(owner => {
        void terminal(owner, inbox).catch(cause => input.report(cause, owner))
      })
      subscriptions.add(stop)
      return () => { stop(); subscriptions.delete(stop) }
    },
    async dispose() {
      if (disposed) return
      disposed = true
      for (const stop of subscriptions) stop()
      subscriptions.clear()
      for (const slot of buffers.values()) {
        const results = await Promise.allSettled([...slot.pending])
        for (const result of results)
          if (result.status === "rejected") input.report(result.reason)
      }
      if (input.closePresentation === true) await call("close")
      buffers.clear()
    },
  }
}
