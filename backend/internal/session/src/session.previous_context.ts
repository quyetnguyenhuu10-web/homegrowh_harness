import { isDeepStrictEqual } from "node:util"
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

/** Read-only checkpoint data, independent from native Session control/result
 * contracts. The Session owner supplies the authoritative checkpoint. */
type CompletedCheckpoint = {
  used: number
  config: Record<string, unknown>
  historyMessageCount: number
  historyFingerprint: string
}

/** Host-proven completed usage may replace first-Session estimation only if
 * the new provider request replays the same fixed context and completed prefix.
 * An assistant-only tail is covered by the previous provider's output usage;
 * new user input must stay in session_current, never in that tail.
 */
export function reusablePreviousContext(previous: CompletedCheckpoint | undefined,
  next: Record<string, unknown>):
    { used: number; historyMessageCount: number; historyFingerprint: string } | undefined {
  if (!previous || !Number.isSafeInteger(previous.used) || previous.used < 0
    || !Number.isSafeInteger(previous.historyMessageCount) || previous.historyMessageCount < 0
    || !/^[0-9a-f]{64}$/.test(previous.historyFingerprint)
    || !object(previous.config) || !object(next.conversation)
    || !object(previous.config.conversation)
    || !object(next.context) || !object(previous.config.context))
    return undefined
  if (!isDeepStrictEqual(previous.config.model, next.model)
    || !isDeepStrictEqual(previous.config.protocol, next.protocol)
    || !isDeepStrictEqual(previous.config.tools, next.tools)
    || previous.config.conversation.context_prompt !== next.conversation.context_prompt
    || previous.config.context.limit_tokens !== next.context.limit_tokens
    || previous.config.context.compact_threshold_tokens !== next.context.compact_threshold_tokens)
    return undefined
  const history = next.conversation.history
  if (!Array.isArray(history)
    || previous.historyMessageCount >= history.length)
    return undefined
  // Raw DB tool results and native modelText are intentionally DIFFERENT.
  // Never compare them with JS deep equality. Native verifies the SHA-256
  // prefix AFTER applying the same model-facing projection as at close.
  // Only the assistant completion may be appended beyond that prefix.
  if (!history.slice(previous.historyMessageCount).every(message =>
    object(message) && message.role === "assistant"))
    return undefined
  return { used: previous.used,
    historyMessageCount: previous.historyMessageCount,
    historyFingerprint: previous.historyFingerprint }
}
