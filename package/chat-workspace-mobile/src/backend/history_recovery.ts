type RecoveryEvent = {
  source: string
  type: string
  data: unknown
  references: readonly { type: string; value: string }[]
}
type HistoryError = { operation: string; type: string; data: readonly unknown[] }
type RecoveryPorts<Event, Fragment, Projected> = {
  /** The public Send owner selects the canonical history projection. */
  project(events: readonly Event[], fragments: readonly Fragment[], protocolPath: string): Projected
  /** Only the owner of the error contract decides whether this is a canonical gap. */
  isError(cause: unknown): cause is HistoryError
}
type Recovery<Projected> = Projected & {
  interruptedCallIds: string[]
  interruptedSendIds: string[]
}

/** Keep SQLite and the display timeline immutable. When an interrupted Send
 * stopped before the parent tool result, omit ONLY its incomplete final Request
 * from model history. A completed Send or a nonterminal history gap still fails.
 * This is deterministic for both cold DB replay and subsequent warm Sends.
 */
export function recoverInterruptedRequestHistory<Event extends RecoveryEvent, Fragment, Projected extends object>(
  events: readonly Event[], fragments: readonly Fragment[], protocolPath: string,
  ports: RecoveryPorts<Event, Fragment, Projected>,
): Recovery<Projected> {
  // A Send rejected before its first Request did not enter the model context.
  // In contrast, a model-confirmed Request remains a complete user turn even
  // when the provider later fails. Ignore legacy unqualified failure flags.
  const selected = events.flatMap((event, index) =>
    event.type === "user_message"
      && event.data !== null && typeof event.data === "object"
      && "user_message_failed" in event.data && event.data.user_message_failed === true
      && "user_message_failure_stage" in event.data
      && event.data.user_message_failure_stage === "before_request" ? [] : [index])
  const canonical = selected.map(index => events[index]!)
  const projected = selected.map(index => fragments[index]!)
  try {
    return { ...ports.project(
      canonical.map(event => ({ ...event, references: [...event.references] })), projected, protocolPath),
      interruptedCallIds: [], interruptedSendIds: [] }
  } catch (cause) {
    if (!ports.isError(cause) || cause.operation !== "validate_tool_history"
      || cause.type !== "protocol_error") throw cause
    const callIds = cause.data.flatMap(item =>
      item && typeof item === "object" && "call_ids" in item && Array.isArray(item.call_ids)
        ? item.call_ids.filter((id): id is string => typeof id === "string" && id.length > 0) : [])
    if (!callIds.length) throw cause
    const run = (event: Event): string | undefined =>
      event.references.find(ref => ref.type === "desktop_run_id")?.value
    const completed = new Set(canonical.filter(event => event.source === "sessions_v2"
      && event.type === "session_finished").map(run).filter((id): id is string => !!id))
    const cuts = new Map<string, number>()
    for (const callId of callIds) {
      const callIndex = canonical.findIndex(event =>
        event.source === "sessions_v2"
        && ["tool_snapshot", "tool_call", "tool_ready"].includes(event.type)
        && event.data && typeof event.data === "object"
        && "tool_call" in event.data && event.data.tool_call
        && typeof event.data.tool_call === "object"
        && "id" in event.data.tool_call && event.data.tool_call.id === callId)
      if (callIndex < 0) throw cause
      const sendId = run(canonical[callIndex]!)
      if (!sendId || completed.has(sendId)) throw cause
      let start = -1
      for (let i = 0; i <= callIndex; i++) {
        if (run(canonical[i]!) === sendId && canonical[i]!.source === "sessions_v2"
          && canonical[i]!.type === "request_start") start = i
      }
      if (start < 0) throw cause
      if (canonical.slice(callIndex + 1).some(event => run(event) === sendId
        && event.source === "sessions_v2" && event.type === "request_start"))
        throw cause
      cuts.set(sendId, Math.min(cuts.get(sendId) ?? start, start))
    }
    const retained = canonical.flatMap((event, index) => {
      const cutoff = cuts.get(run(event) ?? "")
      return cutoff === undefined || index < cutoff ? [index] : []
    })
    // Never accept a partial model history by bypassing validation: a second
    // gap anywhere else is still a hard error.
    const recovered = ports.project(
      retained.map(index => ({ ...canonical[index]!, references: [...canonical[index]!.references] })),
      retained.map(index => projected[index]!), protocolPath)
    return { ...recovered, interruptedCallIds: callIds, interruptedSendIds: [...cuts.keys()] }
  }
}
