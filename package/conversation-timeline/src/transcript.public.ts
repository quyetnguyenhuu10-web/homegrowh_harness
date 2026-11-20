import type { TextChannel, TextFragment, TextIdentity, TextRow } from "./types.js"
import { call, copyValue, failure, identity, timestamp } from "./error.js"

/** Provider-neutral accumulation. Parsing JSON/SSE and choosing row IDs belong
 * to the caller. Native aggregate streams and provider scopes can use distinct
 * streamId values; the SDK never guesses a provider or invents text. */
export function createTextTranscript(options: { rowId: (input: TextIdentity & { channel: TextChannel }) => string }) {
  const rows = new Map<string, TextRow>()
  const frames = new Map<string, number>()
  const sequences = new Map<string, number>()
  const starts = new Map<string, number>()
  const check = (input: TextIdentity & { timestampMs: number }) => {
    identity(input.conversationId, "transcript"); identity(input.sendId, "transcript"); identity(input.streamId, "transcript")
    timestamp(input.timestampMs, "transcript")
  }
  const idFor = (input: TextIdentity, channel: TextChannel) => {
    const id = call("row_id", () => options.rowId({ ...input, channel }))
    identity(id, "row_id")
    return id
  }
  const make = (id: string, input: TextIdentity & { timestampMs: number }, channel: TextChannel,
    content: string, streaming: boolean): TextRow => {
    const frame = streaming ? (frames.get(id) ?? 0) + 1 : frames.get(id) ?? 0
    frames.set(id, frame)
    if (channel === "reasoning" && !starts.has(id)) starts.set(id, input.timestampMs)
    const row: TextRow = { id, type: channel === "content" ? "reply" : "thinking", content, streamId: input.streamId,
      ...(channel === "reasoning" ? { lifecycle: { status: streaming ? "running" : "completed",
        startedAtMs: starts.get(id) ?? input.timestampMs,
        ...(streaming ? {} : { finishedAtMs: input.timestampMs }) } } : {}),
      ...(streaming ? { tokenStream: { ownerId: id, frame } } : {}) }
    rows.set(id, row)
    return copyValue(row)
  }
  return {
    /** Allows a wire adapter to discard duplicates before decoding their payload. */
    lastSequence(input: TextIdentity): number | undefined {
      identity(input.conversationId, "transcript"); identity(input.sendId, "transcript"); identity(input.streamId, "transcript")
      return sequences.get(JSON.stringify([input.conversationId, input.sendId, input.streamId]))
    },
    delta(input: TextIdentity & { timestampMs: number; sequence: number; fragments: readonly TextFragment[] }): TextRow[] {
      check(input)
      if (!Number.isSafeInteger(input.sequence) || input.sequence < 0)
        throw failure("transcript", "Fragment sequence must be a nonnegative safe integer")
      if (!Array.isArray(input.fragments) || input.fragments.some(fragment =>
        !fragment || (fragment.channel !== "content" && fragment.channel !== "reasoning") || typeof fragment.text !== "string"))
        throw failure("transcript", "Invalid text fragments")
      const key = JSON.stringify([input.conversationId, input.sendId, input.streamId])
      if (input.sequence <= (sequences.get(key) ?? -1)) return []
      // Resolve every caller-supplied identity before changing accumulated text.
      const fragments = input.fragments.map(fragment => ({ ...fragment, id: idFor(input, fragment.channel) }))
      const result = fragments.map(fragment => make(fragment.id, input, fragment.channel,
        (rows.get(fragment.id)?.content ?? "") + fragment.text, true))
      sequences.set(key, input.sequence)
      return result
    },
    snapshot(input: TextIdentity & { timestampMs: number; channel: TextChannel; content: string }): TextRow {
      check(input)
      if ((input.channel !== "content" && input.channel !== "reasoning") || typeof input.content !== "string")
        throw failure("transcript", "Invalid text snapshot")
      return make(idFor(input, input.channel), input, input.channel, input.content, false)
    },
    rows: (): TextRow[] => [...rows.values()].map(row => copyValue(row)),
    /** Explicit presentation EOF; the caller supplies its confirmed boundary time. */
    finish(atMs: number): TextRow[] {
      timestamp(atMs, "finish")
      const output = [...rows.values()].map(({ tokenStream: _tokenStream, ...row }) =>
        row.type === "thinking" && row.lifecycle?.status === "running"
          ? { ...row, lifecycle: { ...row.lifecycle, status: "completed" as const,
              finishedAtMs: Math.max(row.lifecycle.startedAtMs, atMs) } } : row)
      rows.clear()
      for (const row of output) rows.set(row.id, row)
      return output.map(row => copyValue(row))
    },
  }
}
