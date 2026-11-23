import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { is_hh_error, normalize_error, type HHError } from "@hh/error-contract"
import { HubChannel } from "@hh/message-hub/channel"
import type { SessionToolExecution } from "@hh/desktop-session/types"
import { createToolDispatchBroker, type DispatchJob, type DispatchRoute,
  type DispatchOutcome, type ToolFailure } from "./tool_dispatch_broker.js"

type RecordValue = Record<string, unknown>
type NativeEvent = {
  source: string; level: number; type: string
  references: Array<{ type: string; value: string }>; data: unknown
}
type NativePacket = {
  version: 1; id: string; operation: string; events: NativeEvent[]
  value: unknown; error: ToolFailure | null
}
type ProgressState = {
  jobId: string; route: DispatchRoute; requestId: string
  events: NativeEvent[]; chain: Promise<void>; failed?: unknown; completed: boolean
}
type OpenSend = {
  conversationId: string; sendId: string
  hub: HubChannel; inbox: string; stop: AbortController
  requestIds: Set<string>
}
type PreparedRoute = SessionToolExecution

const record = (value: unknown): value is RecordValue =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const valid = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 256
  && !/[\u0000-\u001f\u007f]/.test(value)
const decimal = (value: unknown, zero = false): value is string =>
  typeof value === "string" && (zero ? /^(0|[1-9][0-9]*)$/ : /^[1-9][0-9]*$/).test(value)
  && value.length <= 20 && BigInt(value) <= 18446744073709551615n
const fault = (operation: string, message: string, data: unknown[] = []): HHError => ({
  source: "backend", operation, type: "protocol_error", message, data, causes: [],
})
const originalError = (error: unknown, operation: string): ToolFailure =>
  is_hh_error(error) ? error : normalize_error(error, { source: "backend", operation })
const routeOf = (job: DispatchJob): DispatchRoute => ({
  conversationId: job.conversationId, sendId: job.sendId,
  turnId: job.turnId, toolIndex: job.toolIndex, toolCallId: job.toolCall.id,
})
const nativeEvent = (value: unknown): value is NativeEvent =>
  record(value) && valid(value.source) && valid(value.type)
  && Number.isInteger(value.level) && (value.level as number) >= 0 && (value.level as number) <= 5
  && Array.isArray(value.references) && value.references.every(ref =>
    record(ref) && typeof ref.type === "string" && typeof ref.value === "string")
  && Object.hasOwn(value, "data")

/** Root owns one native Hub per ACTIVE Send. The Chat process executes each
 * tool locally and returns the original result packet over the existing
 * authenticated Workspace HTTP RPC. Native Session alone emits EventPort. */
export function createRootToolExecutionBridge(input: {
  nativeExecutable: string
  callWorkspace(operation: "executor.tool_dispatch" | "executor.tool_finish",
    args: RecordValue, signal: AbortSignal): Promise<unknown>
  ownHub?: typeof HubChannel.own
}) {
  const broker = createToolDispatchBroker()
  const sends = new Map<string, OpenSend>()
  const keyOf = (conversationId: string, sendId: string) =>
    JSON.stringify([conversationId, sendId])
  const responses = new Map<string, NativePacket>()
  const progressStates = new Map<string, ProgressState>()
  let closed = false

  const submitWorkspaceResult = async (job: DispatchJob): Promise<void> => {
    const send = sends.get(keyOf(job.conversationId, job.sendId))
    if (!send) return
    const nativeRequest = job.nativePacket
    const responseKey = keyOf(job.conversationId, job.sendId) + "/" + String(
      record(nativeRequest) ? nativeRequest.id : "")
    const state: ProgressState = { jobId: job.id, route: routeOf(job),
      requestId: record(nativeRequest) ? String(nativeRequest.id) : "",
      events: [], chain: Promise.resolve(), completed: false }
    progressStates.set(responseKey, state)
    try {
      const result = await input.callWorkspace("executor.tool_dispatch", {
        ...routeOf(job), packet: nativeRequest,
      }, send.stop.signal)
      if (!record(nativeRequest) || !record(result) || result.version !== 1
        || result.id !== nativeRequest.id
        || (result.operation !== "executed" && result.operation !== "failed")
        || !Array.isArray(result.events) || !result.events.every(nativeEvent)
        || result.events.some(event => (event as NativeEvent).type === "tool_result")
        || !Object.hasOwn(result, "value") || !Object.hasOwn(result, "error"))
        throw fault("tool_dispatch_http", "Workspace changed the original native tool response schema",
          [{ conversationId: job.conversationId, sendId: job.sendId, toolCallId: job.toolCall.id }])
      await state.chain
      if (state.failed) throw state.failed
      if (!isDeepStrictEqual(result.events.slice(0, state.events.length), state.events))
        throw fault("tool_dispatch_http", "Workspace final native event history disagrees with delivered progress",
          [{ conversationId: job.conversationId, sendId: job.sendId, requestId: state.requestId }])
      const outcome: DispatchOutcome = { value: result.value, error: result.error } as DispatchOutcome
      // Result integrity and pending Session ownership are checked atomically
      // before storing transport events. A late/replayed reply is rejected.
      broker.submit(job.id, routeOf(job), outcome)
      state.completed = true
      responses.set(responseKey, { ...(result as NativePacket),
        events: (result.events as NativeEvent[]).slice(state.events.length) })
    } catch (cause) {
      await state.chain
      state.completed = true
      const failure = originalError(cause, "tool_dispatch_http")
      try {
        broker.submit(job.id, routeOf(job), { value: null, error: failure })
        responses.set(responseKey,
          { version: 1, id: (nativeRequest as RecordValue).id as string,
          operation: "failed", events: [], value: null, error: failure })
      } catch {
        // A cancelled or expired Session has already discarded this job.
      }
    }
  }
  // One queue owner for every ACTIVE Session. Tool executions run concurrently,
  // so a slow tool in one conversation cannot block another conversation.
  const pump = (async () => {
    while (!closed) {
      const job = await broker.next(null)
      if (!job) continue
      if ("kind" in job) {
        if (job.kind === "start") broker.started(job.id, { value: true, error: null })
        continue
      }
      void submitWorkspaceResult(job)
    }
  })()

  const sendPacket = async (send: OpenSend, destination: string, packet: NativePacket) => {
    if (closed || send.stop.signal.aborted) return
    await send.hub.send(destination, Buffer.from(JSON.stringify(packet), "utf8"))
  }
  const acceptPacket = async (send: OpenSend, packet: unknown): Promise<void> => {
    if (!record(packet) || packet.version !== 1 || !valid(packet.id)
      || !/^tool\.reply\.\d+\.\d+$/.test(packet.id)
      || send.requestIds.has(packet.id))
      throw fault("tool_dispatch_hub", "Native Hub request has an invalid or repeated ID")
    send.requestIds.add(packet.id)
    try {
      let outgoing: NativePacket
      if (packet.operation === "finish") {
        const replied = await input.callWorkspace("executor.tool_finish", {
          conversationId: send.conversationId, sendId: send.sendId, packet,
        }, send.stop.signal)
        if (!record(replied) || replied.version !== 1 || replied.id !== packet.id
          || !Array.isArray(replied.events) || !replied.events.every(nativeEvent)
          || replied.events.some(event => (event as NativeEvent).type === "tool_result")
          || !Object.hasOwn(replied, "value") || !Object.hasOwn(replied, "error"))
          throw fault("tool_dispatch_finish", "Workspace returned an invalid native finish acknowledgement")
        outgoing = replied as NativePacket
      } else if (packet.operation === "execute") {
        if (!decimal(packet.turn_id) || !decimal(packet.tool_index, true)
          || !record(packet.call) || !valid(packet.call.id)
          || !record(packet.call.function) || !valid(packet.call.function.name)
          || typeof packet.call.function.arguments !== "string"
          || (packet.lane !== "ordinary" && packet.lane !== "batch" && packet.lane !== "isolated"))
          throw fault("tool_dispatch_hub", "Native Hub tool request has invalid call coordinates")
        const jobPayload = {
          conversationId: send.conversationId, sendId: send.sendId,
          turnId: packet.turn_id, toolIndex: packet.tool_index,
          toolCall: packet.call as DispatchJob["toolCall"],
          trustedUnsandboxed: false, approvedChildren: [], approvedWritePaths: [],
          nativePacket: packet,
        }
        const promise = broker.dispatch(jobPayload, send.stop.signal)
        // Promise resolution means Root has already validated the raw result
        // against the exact five-part native identity.
        const result = await promise
        const responseKey = keyOf(send.conversationId, send.sendId) + "/" + packet.id
        const candidate = responses.get(responseKey)
        if (!candidate) throw fault("tool_dispatch_hub", "Workspace result had no native packet")
        responses.delete(responseKey)
        outgoing = { ...candidate, value: result.value, error: result.error }
      } else {
        throw fault("tool_dispatch_hub", "Session requested unsupported native tool operation")
      }
      await sendPacket(send, packet.id, outgoing)
    } catch (cause) {
      if (!send.stop.signal.aborted && !closed) await sendPacket(send, packet.id, {
        version: 1, id: packet.id as string, operation: "failed", events: [],
        value: null, error: originalError(cause, "tool_dispatch_hub"),
      })
    } finally {
      // Completed native request IDs remain fenced for the Send lifetime.
      if (record(packet) && typeof packet.id === "string")
        progressStates.delete(keyOf(send.conversationId, send.sendId) + "/" + packet.id)
    }
  }
  const consume = (send: OpenSend) => {
    void (async () => {
      while (!closed && !send.stop.signal.aborted) {
        const received = await send.hub.receive(send.inbox)
        if (received.kind !== "data") continue
        let packet: unknown
        try { packet = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(received.payload)) }
        catch { throw fault("tool_dispatch_hub", "Invalid native Hub JSON") }
        void acceptPacket(send, packet).catch(() => {
          // A failure from an already closed Hub cannot affect its successor.
          if (!send.stop.signal.aborted) finish(send.conversationId, send.sendId)
        })
      }
    })().catch(() => {
      if (!closed && !send.stop.signal.aborted) finish(send.conversationId, send.sendId)
    })
  }

  const finish = (conversationId: string, sendId: string): void => {
    const key = keyOf(conversationId, sendId)
    const send = sends.get(key)
    if (!send) return
    sends.delete(key)
    for (const stateKey of progressStates.keys())
      if (stateKey.startsWith(key + "/")) progressStates.delete(stateKey)
    send.stop.abort()
    broker.finish(conversationId, sendId)
    send.hub.close()
  }
  return {
    /** Called only by the authenticated Chat reverse HTTP capability. A
     * stream offset is the zero-based count of earlier original native events,
     * so repeated delivery can be acknowledged without re-emitting it. */
    async progress(input: RecordValue): Promise<boolean> {
      const { conversationId, sendId, turnId, toolIndex, toolCallId, requestId, offset, events } = input
      if (closed || !valid(conversationId) || !valid(sendId) || !decimal(turnId)
        || !decimal(toolIndex, true) || !valid(toolCallId) || !valid(requestId)
        || !Number.isSafeInteger(offset) || (offset as number) < 0
        || !Array.isArray(events) || events.length > 1024 || !events.every(nativeEvent)
        || events.some(event => (event as NativeEvent).type === "tool_result"))
        throw fault("tool_dispatch_event", "Invalid original native progress routing envelope")
      const key = keyOf(conversationId, sendId) + "/" + requestId
      const state = progressStates.get(key)
      const send = sends.get(keyOf(conversationId, sendId))
      const route: DispatchRoute = { conversationId, sendId, turnId, toolIndex, toolCallId }
      if (!state || !send || !isDeepStrictEqual(state.route, route) || state.requestId !== requestId)
        throw fault("tool_dispatch_event", "Progress does not belong to a pending native Session tool")
      const task = state.chain.then(async () => {
        if (state.failed) throw state.failed
        broker.assertPending(state.jobId, route)
        const next = state.events.length
        if ((offset as number) > next)
          throw fault("tool_dispatch_event", "Progress skipped a native event offset")
        const overlap = Math.min(events.length, next - (offset as number))
        if (!isDeepStrictEqual(events.slice(0, overlap),
          state.events.slice(offset as number, (offset as number) + overlap)))
          throw fault("tool_dispatch_event", "Native progress retry changed a previously accepted event")
        if (state.completed && (offset as number) + events.length > next)
          throw fault("tool_dispatch_event", "New progress arrived after native tool completion")
        const fresh = events.slice(overlap) as NativeEvent[]
        if (fresh.length) {
          await sendPacket(send, requestId, { version: 1, id: requestId,
            operation: "event", events: fresh, value: null, error: null })
          state.events.push(...fresh)
        }
        return true
      })
      state.chain = task.then(() => undefined, cause => { state.failed = cause })
      return task
    },
    async start(conversationId: string, sendId: string): Promise<PreparedRoute> {
      const key = keyOf(conversationId, sendId)
      if (closed || !valid(conversationId) || !valid(sendId) || sends.has(key))
        throw fault("tool_dispatch_start", "Root Session tool route is closed or already active")
      const endpoint = `\\\\.\\pipe\\hh-session-tool-${randomUUID()}`
      const hub = await (input.ownHub ?? HubChannel.own)(endpoint, input.nativeExecutable)
      const stop = new AbortController()
      try {
        const inbox = await hub.register("tool.execution")
        if (closed || sends.has(key))
          throw fault("tool_dispatch_start", "Another Root Session already owns this Send")
        const send: OpenSend = { conversationId, sendId, hub, inbox, stop, requestIds: new Set() }
        sends.set(key, send)
        consume(send)
        await broker.prepare(conversationId, sendId, stop.signal)
        return { endpoint, address: "tool.execution" }
      } catch (cause) {
        if (sends.get(key)?.hub === hub) finish(conversationId, sendId)
        else if (!stop.signal.aborted) hub.close()
        throw cause
      }
    },
    finish,
    async close() {
      if (closed) return
      for (const send of [...sends.values()]) finish(send.conversationId, send.sendId)
      closed = true
      broker.close()
      await pump
      responses.clear()
      progressStates.clear()
    },
  }
}
