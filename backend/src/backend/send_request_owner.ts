import type { ChatInput, ConversationActivityEvent, HostEvent, ProtocolError as HHError } from "@hh/desktop-protocol/types"
import type { ActiveControl } from "./host.types.js"
import type { SendLifecyclePort } from "./send_lifecycle_owner.contract.js"

/** The Request coordinator needs only these capabilities, not concrete worker,
 * intervention, catalog or Session runtime implementations. */
type SendRequestDependencies<Owner extends { id: string; directory: string }> = {
  ownerFor(id: string): Owner
  sends: Map<string, { fingerprint: string; activity: ConversationActivityEvent }>
  active: Map<string, string>
  controls: Map<string, ActiveControl>
  undoTasks: Map<string, Promise<void>>
  sendTasks: Map<string, Promise<void>>
  tasks: Set<Promise<void>>
  sessionRows: {
    begin(owner: string, sendId: string): Promise<void>
    handoff(owner: string, sendId: string, retractUserMessage?: boolean): Promise<void>
    isActive(owner: string): boolean
  }
  flow: {
    runSend(owner: Owner, input: ChatInput, control: ActiveControl): Promise<void>
    cancelledInPreflight: symbol
    retractUnaccepted(owner: string, sendId: string, control: ActiveControl): Promise<void>
    checkpointHandoff(owner: string, sendId: string, nativeClosed: boolean): Promise<unknown>
    clearCancelRows(owner: string, sendId: string): void
    flushCompleted(owner: string, sendId: string): void
  }
  /** Public composition performs queue policy; callbacks run without awaiting. */
  onAdmitted(conversationId: string, sendId: string): void
  onReleased(conversationId: string, sendId: string): void
  isClosing(): boolean
  models(): readonly { model_id: string; multimodal?: string[] }[]
  validateModel?(owner: Owner, input: ChatInput): void | Promise<void>
  /** Only the Public Host owns native-image validation and its file access policy. */
  checkImages(directory: string, images: NonNullable<ChatInput["images"]>): Promise<void>
  /** The public protocol error factory supplies the exact six-field failure. */
  invalidSend(message: string): HHError
  /** Host composes the lifecycle implementation; the leaf sees only its port. */
  runOwnedSend(owner: SendLifecyclePort<HHError>): Promise<void>
  runtimes: Map<string, number | bigint>
  closeRuntime(conversationId: string, runtimeId: number | bigint): Promise<void>
  normalize(cause: unknown, operation: "send" | "close_runtime" | "handoff" | "check_send_images"): HHError
  isError(cause: unknown): cause is HHError
  emit(event: HostEvent): void
  activity(conversationId: string, sendId: string, status: ConversationActivityEvent["status"],
    retractUserMessage?: boolean): void
  rejectWorkspaceApprovals(conversationId: string, sendId: string): void
  rejectExtensionApprovals(conversationId: string, sendId: string): void
  rejectTerminalApprovals(conversationId: string, sendId: string): void
  report(cause: unknown, conversationId: string): HHError
}

/** The backend's single entry owner for a Send: validation, identity, native
 * lease, completion and release. Provider orchestration stays in HostSend,
 * native close and RAM handoff remain in the existing lifecycle owner. */
export function createSendRequestOwner<Owner extends { id: string; directory: string }>(
  deps: SendRequestDependencies<Owner>,
) {
  const { ownerFor, sends, active, controls, undoTasks, sendTasks, tasks,
    sessionRows, flow, onAdmitted, onReleased, isClosing, models, checkImages, invalidSend, runOwnedSend,
    runtimes, closeRuntime, normalize, isError, emit,
    activity, rejectWorkspaceApprovals,
    rejectExtensionApprovals, rejectTerminalApprovals, report } = deps
  // Opaque identity fences the asynchronous metadata read before a queued Send.
  // This is an admission lease only, never evidence of a live native Session.
  const reservations = new Map<string, { conversationId: string; sendId: string }>()
  return {
    reserve(conversationId: string, sendId: string) {
      ownerFor(conversationId)
      if (isClosing() || active.has(conversationId) || undoTasks.has(conversationId) || sends.has(sendId))
        throw invalidSend("Conversation cannot reserve another Send")
      const reservation = { conversationId, sendId }
      reservations.set(conversationId, reservation)
      active.set(conversationId, sendId)
      return reservation
    },
    releaseReservation(reservation: { conversationId: string; sendId: string }) {
      if (reservations.get(reservation.conversationId) !== reservation) return
      reservations.delete(reservation.conversationId)
      if (active.get(reservation.conversationId) === reservation.sendId) active.delete(reservation.conversationId)
    },
    async send(input: ChatInput, reservation?: { conversationId: string; sendId: string }) {
      const owner = ownerFor(input.conversationId ?? "")
      if (isClosing()) throw invalidSend("Desktop is closing")
      const reserved = reservation !== undefined && reservations.get(owner.id) === reservation
        && reservation.sendId === input.id && active.get(owner.id) === input.id
      if (reservation !== undefined && !reserved) throw invalidSend("Queued Send reservation is no longer owned")
      const started = performance.now()
      const trace = process.env.HH_CHAT_SEND_TIMINGS === "1" ? (stage: string) => {
        process.stderr.write(JSON.stringify({ type: "chat_send_timing", conversationId: owner.id,
          sendId: input.id, stage, elapsedMs: performance.now() - started }) + "\n")
      } : undefined
      trace?.("request_received")
      const fingerprint = JSON.stringify([owner.id, input.text, input.items, input.images, input.mcpMentions])
      const previous = sends.get(input.id)
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw invalidSend("Send ID was reused with another payload")
        return { accepted: true, sendId: input.id }
      }
      // The authoritative model policy may live in the Workspace service.
      // Its acknowledgement is an admission barrier, not a local guess.
      await deps.validateModel?.(owner, input)
      if ((!reserved && active.has(owner.id)) || undoTasks.has(owner.id))
        throw invalidSend("Conversation already has an active Send or Undo")
      if (input.images?.length) {
        try {
          await checkImages(owner.directory, input.images)
          const selected = models().find(model => model.model_id === input.items.model_id)
          if (!selected?.multimodal?.includes("image"))
            throw Error("Mô hình đang chọn không hỗ trợ ảnh. Hãy chọn mô hình có khả năng xem ảnh.")
        } catch (cause) {
          const failure = normalize(cause, "check_send_images")
          const message = failure.message
          emit({ type: "image_send_rejected", conversationId: owner.id, sendId: input.id, message, error: failure })
          return { accepted: false, sendId: input.id, message, error: failure }
        }
      }
      if (isClosing()) throw invalidSend("Desktop is closing")
      if (reserved) reservations.delete(owner.id)
      const sendStartedAtMs = Date.now()
      sends.set(input.id, { fingerprint, activity: { conversationId: owner.id, sendId: input.id,
        status: "running", startedAtMs: sendStartedAtMs, prompt: input.text } })
      active.set(owner.id, input.id)
      try { onAdmitted(owner.id, input.id); await sessionRows.begin(owner.id, input.id) }
      catch (cause) { active.delete(owner.id); sends.delete(input.id); throw cause }
      let resolveReady!: () => void
      const ready = new Promise<void>(resolve => { resolveReady = resolve })
      const control: ActiveControl = { sendId: input.id, requested: false, sendStartedAtMs,
        phase: "preflight", cancelBeforeNative: new AbortController(), ready, resolveReady, trace }
      controls.set(owner.id, control)
      // Shutdown may have begun while the RAM admission was pending. Never
      // start native after the Host already enumerated its cancellation set.
      if (isClosing()) { control.requested = true; control.cancelBeforeNative.abort() }
      let terminal = false
      activity(owner.id, input.id, "running")
      const handoff = async (failed: boolean) => {
        if (failed && !control.modelResponded && control.phase === "native")
          await flow.retractUnaccepted(owner.id, input.id, control)
        // Finalize metadata/retract an unaccepted user inside its RAM owner.
        // No timeline readback or render replay: terminal activity is sufficient.
        trace?.("native_released_before_checkpoint")
        await flow.checkpointHandoff(owner.id, input.id, control.phase === "native")
        trace?.("checkpoint_confirmed")
        await sessionRows.handoff(owner.id, input.id, failed && !control.modelResponded)
        trace?.("handoff_acknowledged")
      }
      const task = runOwnedSend({
        conversationId: owner.id, sendId: input.id,
        normalize,
        execute: () => flow.runSend(owner, input, control),
        runtimeId: () => runtimes.get(owner.id),
        closing: () => {},
        closeRuntime: runtimeId => closeRuntime(owner.id, runtimeId),
        cancelledBeforeNative: cause => cause === flow.cancelledInPreflight
          || control.requested && isError(cause) && cause.type === "cancelled_before_native",
        handoff,
        report: cause => { report(cause, owner.id) },
        activity: status => {
          terminal = true
          activity(owner.id, input.id, status, status === "failed" && !control.modelResponded)
          trace?.("terminal_activity_emitted")
        },
        // Durable activity/error receipts already report unresolved native
        // work. Never create another independent transcript status line.
        unresolved: () => {},
        finalize: () => {
          try {
            const current = controls.get(owner.id)
            if (current?.sendId === input.id) current.resolveReady()
            if (terminal && !sessionRows.isActive(owner.id) && active.get(owner.id) === input.id) {
              rejectWorkspaceApprovals(owner.id, input.id)
              rejectExtensionApprovals(owner.id, input.id)
              rejectTerminalApprovals(owner.id, input.id)
              if (controls.get(owner.id)?.sendId === input.id) controls.delete(owner.id)
              flow.clearCancelRows(owner.id, input.id)
              active.delete(owner.id)
              flow.flushCompleted(owner.id, input.id)
              onReleased(owner.id, input.id)
            }
          } finally { tasks.delete(task) }
        },
      })
      sendTasks.set(owner.id, task)
      void task.finally(() => {
        if (sendTasks.get(owner.id) === task) sendTasks.delete(owner.id)
      }).catch(cause => { report(cause, owner.id) })
      tasks.add(task)
      return { accepted: true, sendId: input.id }
    },
  }
}
