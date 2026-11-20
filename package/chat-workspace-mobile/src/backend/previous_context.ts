import { sessionEventRecord } from "./session_event_record.shared_leaf.js"

/** Recovery only reads these durable wire fields; native Session's runtime
 * control/implementation types do not cross into this read-only projection. */
type ContextEvent = {
  source: string
  type: string
  data: unknown
  references: readonly { type: string; value: string }[]
}
type ContextCheckpoint = {
  used: number
  config: Record<string, unknown>
  historyMessageCount: number
  historyFingerprint: string
}
const safe = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0

const runId = (event: ContextEvent): string | undefined =>
  event.references.find(ref => ref.type === "desktop_run_id")?.value

/** An exact context checkpoint is reusable only after a fully closed, confirmed
 * native Session. The previous config and exact close history travel with the
 * number so the next Session can independently verify context continuity.
 * Incomplete/retried/edited histories must not borrow an unrelated checkpoint.
 */
export function previousContextCheckpoint(events: readonly ContextEvent[]):
    ContextCheckpoint | undefined {
  let configIndex = -1
  for (let i = events.length - 1; i >= 0; --i)
    if (events[i]?.source === "chat_workspace" && events[i]?.type === "session_config") {
      configIndex = i
      break
    }
  if (configIndex < 0) return undefined
  const original = events[configIndex]!
  const owner = runId(original)
  if (!owner || !sessionEventRecord(original.data) || !sessionEventRecord(original.data.config)) return undefined

  // A later user send without its own completed session invalidates reuse.
  for (let i = configIndex + 1; i < events.length; ++i)
    if (events[i]?.type === "user_message" && runId(events[i]!) !== owner)
      return undefined

  let closed: ContextEvent | undefined
  let finished: ContextEvent | undefined
  let exact: ContextEvent | undefined
  for (let i = configIndex + 1; i < events.length; ++i) {
    const event = events[i]!
    if (runId(event) !== owner) continue
    if (event.source === "sessions_v2" && event.type === "session_finished")
      finished = event
    if (event.source === "sessions_v2" && event.type === "context_usage"
      && sessionEventRecord(event.data) && event.data.checkpoint_exact === true
      && event.data.tools_completed === 0)
      exact = event
    if (event.source === "session_runtime" && event.type === "command_finished"
      && sessionEventRecord(event.data) && event.data.command === "close")
      closed = event
  }
  if (!closed || !finished || !exact
    || !sessionEventRecord(closed.data) || !sessionEventRecord(closed.data.result)
    || !sessionEventRecord(closed.data.result.usage)
    || !Array.isArray(closed.data.result.history)
    || !safe(closed.data.result.history_message_count)
    || closed.data.result.history_message_count !== closed.data.result.history.length
    || typeof closed.data.result.history_fingerprint !== "string"
    || !/^[a-f0-9]{64}$/.test(closed.data.result.history_fingerprint)
    || !sessionEventRecord(finished.data) || !sessionEventRecord(exact.data))
    return undefined
  const used = closed.data.result.usage.context
  if (!safe(used) || used !== exact.data.used
    || exact.data.checkpoint !== used || finished.data.turn_id !== exact.data.turn_id)
    return undefined
  return { used, config: original.data.config,
    historyMessageCount: closed.data.result.history_message_count,
    historyFingerprint: closed.data.result.history_fingerprint }
}
