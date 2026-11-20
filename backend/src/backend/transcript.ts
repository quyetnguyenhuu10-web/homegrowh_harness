import type { ChatRenderItem } from "@hh/desktop-protocol/types"
import { reference, textRowId } from "./transcript_identity.shared_leaf.js"
export { reference, textRowId, userRowId } from "./transcript_identity.shared_leaf.js"

type TextRow = Extract<ChatRenderItem, { type: "reply" | "thinking" }>
type Identity = { conversationId: string; sendId: string; streamId: string }
type Fragment = { channel: "content" | "reasoning"; text: string }
/** Process-neutral ports; public Host composes the actual two SDK owners. */
export type TranscriptPorts = {
  parser: {
    parse(vendor: string, endpoint: string, payload: unknown): readonly Fragment[]
  }
  accumulator: {
    lastSequence(input: Identity): number | undefined
    delta(input: Identity & { timestampMs: number; sequence: number; fragments: readonly Fragment[] }): TextRow[]
    snapshot(input: Identity & { timestampMs: number; channel: "content" | "reasoning"; content: string }): TextRow
    rows(): TextRow[]
    finish(atMs: number): TextRow[]
  }
  object(value: unknown): value is Record<string, unknown>
  error(operation: string, message: string, data?: unknown[]): unknown
}
/** The text projector consumes only the provider event wire envelope, not
 * the Session runtime's full event/control implementation. */
type ProviderTextEvent = {
  source: string
  type: string
  data: unknown
  timestamp_ms: number | bigint
  references: readonly { type: string; value: string }[]
}
/** Wire/parser adapter only. Text accumulation and frame state belong to the SDK. */
export function createTranscript({ parser, accumulator: transcript, error, object }: TranscriptPorts) {
  return {
    validateProfile(profile: { vendor: string; endpoint: string }) { parser.parse(profile.vendor, profile.endpoint, {}) },
    consume(owner: string, run: string, event: ProviderTextEvent, profile: { vendor: string; endpoint: string }): TextRow[] {
      if (event.source !== "provider" || !object(event.data) || event.data.phase !== "request") return []
      const stream = reference(event, "stream_id")
      if (!stream) throw error("stream", "Provider text event has no native stream_id")
      const input = { conversationId: owner, sendId: run, streamId: stream, timestampMs: Number(event.timestamp_ms) }
      if (event.type === "data" && typeof event.data.raw === "string" && event.data.raw !== "[DONE]") {
        const sequence = event.data.delta_sequence
        if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence < 0)
          throw error("stream", "Provider fragment has no valid delta_sequence")
        if (sequence <= (transcript.lastSequence(input) ?? -1)) return []
        const payload: unknown = JSON.parse(event.data.raw)
        return transcript.delta({ ...input, sequence, fragments: parser.parse(profile.vendor, profile.endpoint, payload) })
      }
      if (event.type === "content_snapshot" && typeof event.data.content === "string")
        return [transcript.snapshot({ ...input, channel: "content", content: event.data.content })]
      if (event.type === "reasoning_snapshot" && typeof event.data.reasoning === "string")
        return [transcript.snapshot({ ...input, channel: "reasoning", content: event.data.reasoning })]
      return []
    },
    rows: transcript.rows,
    finish: () => transcript.finish(Date.now()),
  }
}
