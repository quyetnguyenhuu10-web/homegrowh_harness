import type { Activity, ChatSendOwner } from "@hh/chat-client/types"
import type { DesktopRequest, HostEvent, Result } from "@hh/desktop-protocol/types"
import { is_hh_error } from "@hh/error-contract"

type Cancellation = Extract<HostEvent, { type: "send_lifecycle"; kind: "send_cancel_requested" | "send_cancel_failed" | "send_cancel_confirmed" }>
type Finalizing = { startedAtMs?: number; endedAtMs?: number }
type Entry = { owner: string; id: string; revision: number; receipt?: Activity; pending?: object; acknowledged?: boolean; awaitingInventory?: boolean; unconfirmed?: boolean; presentationEnded?: boolean; finalizing?: Finalizing; abnormalEnd?: boolean; cancellation?: Cancellation; present: boolean }
type Fence = { revision: number; epoch: number }
type Ports = {
  request(request: DesktopRequest): Promise<Result>
  sendOwner: Pick<ChatSendOwner, "terminal" | "recoverOrphans" | "forgetConversation">
  error(operation: string, message: string, data?: unknown[]): unknown
  receive(receipt: Activity): void
  report(cause: unknown): void
  recovered(): void
}

/** One renderer-local projection of backend Send lifecycles. No HTTP error is
 * native EOF. Unknown/disappeared work stops looking live without inventing a
 * terminal receipt or deleting the crash-recovery ledger. */
export function createConversationLifecycle(ports: Ports) {
  const entries = new Map<string, Map<string, Entry>>()
  const listeners = new Set<() => void>()
  const forgotten = new Set<string>()
  const drafts = new Map<string, "submitting" | "uncertain">()
  let revision = 0, epoch = 0, available = false, streamLost = false, disposed = false
  let depth = 0, dirty = false, refreshing: Promise<void> | undefined, again = false
  let failureReported = false
  const key = (owner: string, id: string) => JSON.stringify([owner, id])
  const notify = () => {
    if (depth) { dirty = true; return }
    for (const listener of listeners) listener()
  }
  const changed = () => { ++revision; notify() }
  const batch = (work: () => void) => {
    depth++
    try { work() } finally { if (!--depth && dirty) { dirty = false; notify() } }
  }
  const owned = (owner: string) => [...(entries.get(owner)?.values() ?? [])]
  const get = (owner: string, id: string) => entries.get(owner)?.get(id)
  const put = (entry: Entry) => {
    let bucket = entries.get(entry.owner)
    if (!bucket) { bucket = new Map(); entries.set(entry.owner, bucket) }
    bucket.set(entry.id, entry)
  }
  const all = () => [...entries.values()].flatMap(bucket => [...bucket.values()])
  const terminal = (entry: Entry | undefined) => !!entry?.receipt && entry.receipt.status !== "running"
  const active = (entry: Entry) => entry.present && entry.receipt?.status === "running"
  const live = (entry: Entry) => !entry.presentationEnded && (active(entry) || !!entry.pending)
  const running = (owner: string) => available ? owned(owner).find(entry => !entry.presentationEnded && active(entry))?.receipt : undefined
  const pending = (owner: string) => owned(owner).some(entry => !entry.presentationEnded && !!entry.pending)
  const fence = (): Fence => ({ revision, epoch })
  const validTime = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0
  const validFinalizing = (value: unknown): value is Finalizing => {
    if (!value || typeof value !== "object") return false
    const f = value as Finalizing
    return (f.startedAtMs === undefined || validTime(f.startedAtMs)) && (f.endedAtMs === undefined || validTime(f.endedAtMs))
      && (f.startedAtMs === undefined || f.endedAtMs === undefined || f.startedAtMs <= f.endedAtMs)
  }
  const validate = (value: unknown): Activity[] => {
    const ids = new Set<string>()
    if (!Array.isArray(value) || !value.every((item: Activity) => {
      if (!item || typeof item !== "object" || typeof item.conversationId !== "string" || !item.conversationId
        || typeof item.sendId !== "string" || !item.sendId || !["running", "completed", "failed"].includes(item.status)
        || item.retractUserMessage !== undefined && (item.retractUserMessage !== true || item.status !== "failed")
        || item.presentationEnded !== undefined && item.presentationEnded !== true
        || item.finalizing !== undefined && (item.status !== "running" || item.presentationEnded !== true || !validFinalizing(item.finalizing))
        || item.startedAtMs !== undefined && (!Number.isSafeInteger(item.startedAtMs) || item.startedAtMs < 0)
        || item.prompt !== undefined && typeof item.prompt !== "string"
        || item.pauseState !== undefined && !["pausing", "paused", "resuming"].includes(item.pauseState)
        || item.cancelLifecycle !== undefined && (item.status !== "running" || !validCancellation(item.cancelLifecycle, item.conversationId, item.sendId))) return false
      const identity = key(item.conversationId, item.sendId)
      if (ids.has(identity)) return false
      ids.add(identity); return true
    })) throw ports.error("activity_snapshot", "Invalid conversation lifecycle receipts")
    return value as Activity[]
  }
  const observe = (receipt: Activity) => {
    if (disposed) return
    validate([receipt])
    if (forgotten.has(receipt.conversationId)) return
    const prior = get(receipt.conversationId, receipt.sendId)
    if (terminal(prior)) return
    const abnormalEnd = prior?.abnormalEnd || receipt.status === "failed" || receipt.cancelLifecycle?.kind === "send_cancel_confirmed" || receipt.status === "running" && receipt.presentationEnded === true && !receipt.finalizing
    const entry: Entry = { owner: receipt.conversationId, id: receipt.sendId,
      revision: ++revision, receipt, present: true, cancellation: receipt.status === "running" ? prior?.cancellation : undefined,
      abnormalEnd, finalizing: receipt.status === "running" && !abnormalEnd ? { ...prior?.finalizing, ...receipt.finalizing } : undefined,
      presentationEnded: prior?.presentationEnded || receipt.presentationEnded === true || receipt.cancelLifecycle?.kind === "send_cancel_confirmed" || receipt.status !== "running" }
    if (!prior?.finalizing && !receipt.finalizing) entry.finalizing = undefined
    put(entry)
    batch(() => {
      try {
        if (receipt.status !== "running") ports.sendOwner.terminal(entry.owner, entry.id,
          receipt.status, receipt.retractUserMessage === true)
        else if (receipt.cancelLifecycle) recordCancellation(receipt.cancelLifecycle)
      } catch (cause) { ports.report(cause) } finally { notify() }
    })
  }
  // Native/Rust terminal evidence ends the live UI immediately. Only an
  // authoritative activity receipt settles the recovery ledger. Preserve the
  // tombstone even if a running receipt or inventory arrives afterwards.
  const endPresentation = (owner: string, id: string, finalizing?: Finalizing, abnormal = false) => {
    if (disposed || forgotten.has(owner) || !owner || !id) return
    const prior = get(owner, id)
    if (terminal(prior)) return
    if (prior?.presentationEnded && !abnormal && (!finalizing || prior.abnormalEnd)) return
    if (prior?.abnormalEnd && abnormal) return
    const entry = prior ?? { owner, id, revision: 0, present: false, awaitingInventory: true }
    if (!entry.receipt && !entry.pending) entry.awaitingInventory = true
    entry.presentationEnded = true
    if (abnormal) { entry.abnormalEnd = true; entry.finalizing = undefined }
    else if (finalizing && !entry.abnormalEnd) entry.finalizing = { ...entry.finalizing, ...finalizing }
    entry.revision = ++revision
    put(entry); notify()
  }
  const recordCancellation = (next: Cancellation) => {
    if (disposed || forgotten.has(next.conversationId)) return
    const prior = get(next.conversationId, next.sendId)
    if (terminal(prior)) return
    const last = prior?.cancellation
    // Root owns the attempt. A replay cannot undo an observed outcome, and
    // an older attempt cannot replace a more recent one. A confirmed close
    // is final for this Send even if a stale failure/request arrives later.
    if (last && (last.occurrenceId === next.occurrenceId || last.kind === "send_cancel_confirmed"
      || next.kind !== "send_cancel_confirmed" && (next.timestampMs < last.timestampMs
        || last.cancelId === next.cancelId && (next.kind === "send_cancel_requested"
          || last.kind === "send_cancel_failed" && next.kind === "send_cancel_failed"
            && (last.stage === "settlement" && next.stage === "submission"
              || last.stage === next.stage && last.commandId === next.commandId))))) return
    const entry = prior ?? { owner: next.conversationId, id: next.sendId, revision: 0, present: false }
    entry.cancellation = next
    put(entry)
    // This metadata does not supersede an authoritative activity snapshot.
    changed()
  }
  const isCancelKind = (kind: unknown) => kind === "send_cancel_requested" || kind === "send_cancel_failed" || kind === "send_cancel_confirmed"
  const validRustFrame = (frame: Record<string, unknown>) => {
    const kind = frame.kind
    const nonempty = (field: unknown) => typeof field === "string" && field.length > 0
    const integer = (field: unknown) => typeof field === "number" && Number.isSafeInteger(field)
    return nonempty(frame.occurrenceId) && integer(frame.timestampMs) && (frame.timestampMs as number) >= 0
      && ["pre_native", "native", "post_native"].includes(frame.phase as string)
      && nonempty(frame.trigger) && nonempty(frame.operation) && nonempty(frame.activity)
      && (isCancelKind(kind) ? nonempty(frame.cancelId) : frame.cancelId === undefined || nonempty(frame.cancelId))
      && (frame.requestId === undefined || nonempty(frame.requestId))
      && (frame.activeRequestId === undefined || nonempty(frame.activeRequestId))
      && (frame.commandId === undefined || typeof frame.commandId === "string" && /^[1-9]\d*$/.test(frame.commandId))
      && (kind === "send_cancel_failed" || kind === "send_aborted" || kind === "native_process_exited"
        ? is_hh_error(frame.error) : frame.error === undefined || is_hh_error(frame.error))
      && (kind === "send_cancel_confirmed" || kind === "send_cancel_failed"
        ? frame.stage === "submission" || frame.stage === "settlement" : frame.stage === undefined)
      && (kind === "send_cancel_confirmed" ? frame.proof === "native_cancel_receipt" || frame.proof === "no_native_session" : frame.proof === undefined)
      && (kind !== "native_process_exited" || integer(frame.processId) && (frame.processId as number) > 0
        && (frame.exitCode === null || integer(frame.exitCode)))
  }
  const validCancellation = (value: unknown, owner: string, id: string): value is Cancellation => {
    if (!value || typeof value !== "object") return false
    const frame = value as Record<string, unknown>
    return frame.type === "send_lifecycle" && frame.conversationId === owner && frame.sendId === id
      && isCancelKind(frame.kind) && validRustFrame(frame)
  }
  const observeLifecycle = (value: unknown) => {
    if (!value || typeof value !== "object") throw ports.error("send_lifecycle", "Invalid Send lifecycle envelope")
    const frame = value as Record<string, unknown>
    if (typeof frame.conversationId !== "string" || !frame.conversationId
      || typeof frame.sendId !== "string" || !frame.sendId)
      throw ports.error("send_lifecycle", "Invalid Send lifecycle identity")
    const kind = frame.kind
    if (isCancelKind(kind) || kind === "send_aborted" || kind === "native_process_exited") {
      if (!validRustFrame(frame))
        throw ports.error("send_lifecycle", "Invalid Rust Send lifecycle evidence", [value])
      // A replayed confirmation is self-contained. No local cancel request is
      // required, and no cancellation attempt/rejection stops presentation.
      const owner = frame.conversationId, id = frame.sendId
      batch(() => {
        if (kind === "send_cancel_confirmed" || kind === "send_aborted" || kind === "native_process_exited")
          endPresentation(owner, id, undefined, true)
        if (isCancelKind(kind)) recordCancellation({ ...frame, type: "send_lifecycle" } as Cancellation)
      })
      return
    }
    if (kind === "workspace_send_failed" && (typeof frame.occurrenceId !== "string" || !frame.occurrenceId || !is_hh_error(frame.error)))
      throw ports.error("send_lifecycle", "Invalid Workspace Send failure evidence", [value])
    const event = frame.event as { source?: unknown; type?: unknown; data?: { command?: unknown; state?: unknown } } | undefined
    if (kind === "native_eof") {
      const bounds = validTime(frame.sendStartedAtMs) && validTime(frame.sessionEndedAtMs) && frame.sendStartedAtMs <= frame.sessionEndedAtMs
        ? { startedAtMs: frame.sendStartedAtMs, endedAtMs: frame.sessionEndedAtMs } : {}
      endPresentation(frame.conversationId, frame.sendId, bounds)
      return
    }
    if (event?.source === "sessions_v2" && event.type === "session_finished"
      || event?.source === "session_runtime" && event.type === "command_finished" && event.data?.state === "closed" && event.data.command === "close") {
      endPresentation(frame.conversationId, frame.sendId, {})
      return
    }
    if (typeof kind === "string" && ["native_eof", "send_finished", "workspace_send_failed"].includes(kind)
      || event?.source === "sessions_v2" && typeof event.type === "string" && ["session_finished", "session_failed", "failed", "cancel_finished"].includes(event.type)
      || event?.source === "session_runtime" && (event.type === "runtime_failed"
        || event.type === "command_finished" && event.data?.state === "closed"
          && (event.data.command === "close" || event.data.command === "cancel_session"))) {
      endPresentation(frame.conversationId, frame.sendId, undefined, kind !== "send_finished" || frame.status !== "completed")
    }
  }
  const loseAuthority = () => {
    if (disposed) return
    ++epoch
    if (available) { available = false; changed() }
  }
  // Validate before any writes, and fence both late HTTP replies and receipts
  // that arrived via SSE while the snapshot was in flight.
  const filter = (value: unknown, started: Fence, owner?: string) => {
    const receipts = validate(value)
    if (owner !== undefined && receipts.some(receipt => receipt.conversationId !== owner))
      throw ports.error("activity_snapshot", "Activity snapshot has another conversation owner")
    if (started.epoch !== epoch || disposed) return []
    return receipts.filter(receipt => !forgotten.has(receipt.conversationId)
      && (get(receipt.conversationId, receipt.sendId)?.revision ?? -1) <= started.revision)
  }
  const reconcile = (value: unknown, started: Fence) => {
    const receipts = validate(value)
    if (disposed || started.epoch !== epoch) return
    const before = all().filter(active)
    const present = new Set(receipts.map(receipt => key(receipt.conversationId, receipt.sendId)))
    batch(() => {
      for (const receipt of filter(receipts, started)) ports.receive(receipt)
      for (const entry of all()) {
        if (entry.revision > started.revision || present.has(key(entry.owner, entry.id)) || (!active(entry) && !(entry.pending && entry.acknowledged) && !entry.awaitingInventory)) continue
        // A complete inventory may omit a pre-restart Send. It is no longer
        // confirmed live, but absence does not prove success or failure.
        entry.present = false; entry.pending = undefined; entry.awaitingInventory = false; entry.revision = ++revision
        entry.unconfirmed = true; notify()
      }
      if (!available && !streamLost) { available = true; changed() }
    })
    if (before.some(entry => !owned(entry.owner).some(active))) ports.recovered()
  }
  const refresh = (): Promise<void> => {
    if (disposed) return Promise.resolve()
    if (refreshing) { again = true; return refreshing }
    const started = fence()
    const task = (async () => {
      try {
        const result = await ports.request({ method: "activity_snapshot" })
        if (disposed || started.epoch !== epoch) return
        if (result.error) throw result.error
        reconcile(result.value, started)
        failureReported = false
      } catch (cause) {
        if (disposed || started.epoch !== epoch) return
        loseAuthority()
        if (!failureReported) { failureReported = true; ports.report(cause) }
      }
    })()
    refreshing = task
    void task.finally(() => {
      if (refreshing !== task) return
      refreshing = undefined
      if (again && !disposed) { again = false; void refresh() }
    })
    return task
  }
  const submissionFailed = (owner: string, id: string, awaitingInventory = false) => {
    const entry = get(owner, id)
    if (!entry || terminal(entry)) return
    const changedPending = !!entry.pending
    const needsInventory = awaitingInventory && !active(entry) && !entry.awaitingInventory
    if (!changedPending && !needsInventory && entry.presentationEnded && !entry.finalizing) return
    entry.pending = undefined
    if (needsInventory) entry.awaitingInventory = true
    entry.presentationEnded = true
    entry.abnormalEnd = true; entry.finalizing = undefined
    if (!active(entry)) entry.unconfirmed = true
    entry.revision = ++revision; notify()
  }
  const failedRequest = (request: DesktopRequest, cause: unknown) => {
    if (disposed) return
    if (request.method === "send" && request.input.conversationId)
      submissionFailed(request.input.conversationId, request.input.id, true)
    const failure = cause as { source?: string; operation?: string; type?: string }
    if (failure?.operation === "chat_api" && failure.type === "dependency_error"
      || failure?.source === "workspace_frontend" && failure.operation === "proxy" && failure.type === "http_error") loseAuthority()
    // Business rejection is NOT evidence that any unrelated Send ended.
    // One inventory read reconciles all owners, without opening a viewport.
    void refresh()
  }
  return {
    revision: () => revision,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    observe, observeLifecycle, fence, filter, reconcile, refresh, loseAuthority, submissionFailed,
    connectionLost() { streamLost = true; loseAuthority() },
    connectionRestored() { streamLost = false; return refresh() },
    available: () => available,
    beginDraft(id: string) {
      if (!available || drafts.has(id)) return false
      drafts.set(id, "submitting"); changed(); return true
    },
    finishDraft(id: string, uncertain = false) {
      if (uncertain) drafts.set(id, "uncertain")
      else drafts.delete(id)
      changed()
    },
    draftPending: (id: string) => drafts.get(id) === "submitting",
    canSubmitDraft: (id: string) => available && !drafts.has(id),
    isBusy(owner: string) { return available && (pending(owner) || !!running(owner)) },
    isRunning: (owner: string) => !!running(owner),
    running(owner: string) {
      const receipt = running(owner)
      return receipt && typeof receipt.startedAtMs === "number" && typeof receipt.prompt === "string"
        ? { sendId: receipt.sendId, startedAtMs: receipt.startedAtMs, prompt: receipt.prompt, pauseState: receipt.pauseState } : null
    },
    unconfirmed(owner: string) { return !available || (!running(owner) && !pending(owner) && owned(owner).some(entry => entry.unconfirmed)) },
    canSubmit(owner: string) { return available && !forgotten.has(owner) && !owned(owner).some(entry => entry.pending || entry.awaitingInventory || entry.presentationEnded && active(entry)) },
    isKnownActive(owner: string, id: string) { const entry = get(owner, id); return available && !!entry && !entry.presentationEnded && active(entry) },
    isSendLive(owner: string, id: string) { const entry = get(owner, id); return available && !!entry && live(entry) },
    finalizingSend(owner: string) {
      if (!available || owned(owner).some(live)) return undefined
      const entry = owned(owner).find(entry => entry.finalizing && !entry.abnormalEnd && !terminal(entry) && (active(entry) || !!entry.pending || entry.awaitingInventory) && !entry.unconfirmed)
      if (!entry) return undefined
      return { sendId: entry.id, startedAtMs: entry.receipt?.startedAtMs, ...entry.finalizing }
    },
    cancellation(owner: string, id: string): Readonly<Cancellation> | undefined { return get(owner, id)?.cancellation },
    presentationEnded(owner: string) { return owned(owner).some(entry => entry.presentationEnded) && !owned(owner).some(live) },
    beginPending(owner: string, id: string) {
      if (disposed) return () => {}
      const prior = get(owner, id)
      if (prior?.receipt || prior?.pending || prior?.presentationEnded) return () => {}
      const intent = {}
      const entry: Entry = { owner, id, revision: ++revision, pending: intent, present: false, cancellation: prior?.cancellation }
      put(entry); notify()
      return () => {
        if (get(owner, id)?.pending !== intent) return
        entry.pending = undefined; entry.revision = ++revision; notify()
      }
    },
    recover(owner: string) {
      if (available) ports.sendOwner.recoverOrphans(owner, new Set(owned(owner).filter(active).map(entry => entry.id)))
    },
    forget(owner: string) {
      forgotten.add(owner)
      entries.delete(owner)
      ports.sendOwner.forgetConversation(owner); changed()
    },
    async request(request: DesktopRequest): Promise<unknown> {
      let result: Result
      try {
        result = await ports.request(request)
        if (result.error) throw result.error
      } catch (cause) { failedRequest(request, cause); throw cause }
      if (request.method === "send" && request.input.conversationId) {
        const value = result.value as { accepted?: boolean; sendId?: string } | null
        if (value?.accepted === false && value.sendId === request.input.id)
          ports.receive({ conversationId: request.input.conversationId, sendId: request.input.id, status: "failed", retractUserMessage: true })
        else if (value?.accepted !== true || value.sendId !== request.input.id) {
          submissionFailed(request.input.conversationId, request.input.id, true); void refresh()
        } else {
          const entry = get(request.input.conversationId, request.input.id)
          if (entry?.pending) { entry.acknowledged = true; entry.revision = ++revision; void refresh() }
        }
      }
      return result.value
    },
    dispose() { disposed = true; ++epoch; again = false; listeners.clear() },
  }
}
