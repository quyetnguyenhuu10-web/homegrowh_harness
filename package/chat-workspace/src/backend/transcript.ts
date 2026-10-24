import { createHash } from "node:crypto"
import { createTokenDeltaParser } from "../../lib/parse_token/dist/parse_token.public.js"
import type { SessionEvent } from "../../internal/session/dist/session.public.js"
import type { ChatRenderItem } from "../protocol.public.js"
import { error, object } from "../protocol.public.js"

type TextRow = Extract<ChatRenderItem, { type: "reply" | "thinking" }>
type Channel = "content" | "reasoning"
export function textRowId(owner: string, run: string, stream: string, channel: Channel): string {
  return `text-${createHash("sha256").update(JSON.stringify([owner, run, stream, channel])).digest("hex")}`
}
export const userRowId = (_owner: string, inputId: string) => inputId
export function reference(event: { references: readonly { type: string; value: string }[] }, type: string) {
  return event.references.find(ref => ref.type === type)?.value
}
export function createTranscript(document: unknown) {
  const parser = createTokenDeltaParser(document)
  const rows = new Map<string, TextRow>()
  const frames = new Map<string, number>()
  const lastDelta = new Map<string, number>()
  const thinkingStarts = new Map<string, number>()
  return {
    validateProfile(profile: { vendor: string; endpoint: string }) { parser.parse(profile.vendor, profile.endpoint, {}) },
    /** Synchronous presentation path, invoked before the durable dispatcher.
     * Native snapshots aggregate output scopes, so the row uses native stream
     * + channel (not event.sequence or a provisional per-fragment identity).
     */
    consume(owner: string, run: string, event: SessionEvent, profile: { vendor: string; endpoint: string }): TextRow[] {
      if (event.source !== "provider" || !object(event.data) || event.data.phase !== "request") return []
      const stream = reference(event, "stream_id")
      if (!stream) throw error("stream", "Provider text event has no native stream_id")
      const output: TextRow[] = []
      const row = (channel: Channel, content: string, streaming: boolean) => {
        const id = textRowId(owner, run, stream, channel)
        const frame = streaming ? (frames.get(id) ?? 0) + 1 : frames.get(id) ?? 0
        frames.set(id, frame)
        if (channel === "reasoning" && !thinkingStarts.has(id)) thinkingStarts.set(id, Number(event.timestamp_ms))
        const item: TextRow = { id, type: channel === "content" ? "reply" : "thinking", content, streamId: stream,
          ...(channel === "reasoning" ? { lifecycle: { status: streaming ? "running" as const : "completed" as const,
            startedAtMs: thinkingStarts.get(id) ?? Number(event.timestamp_ms),
            ...(streaming ? {} : { finishedAtMs: Number(event.timestamp_ms) }) } } : {}),
          ...(streaming ? { tokenStream: { ownerId: id, frame } } : {}) }
        rows.set(id, item)
        output.push(item)
      }
      if (event.type === "data" && typeof event.data.raw === "string" && event.data.raw !== "[DONE]") {
        const sequence = event.data.delta_sequence
        const deltaKey = JSON.stringify([owner, run, stream])
        if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence < 0)
          throw error("stream", "Provider fragment has no valid delta_sequence")
        if (sequence <= (lastDelta.get(deltaKey) ?? -1)) return []
        const payload: unknown = JSON.parse(event.data.raw)
        const fragments = parser.parse(profile.vendor, profile.endpoint, payload)
        for (const delta of fragments) {
          const id = textRowId(owner, run, stream, delta.channel)
          row(delta.channel, (rows.get(id)?.content ?? "") + delta.text, true)
        }
        lastDelta.set(deltaKey, sequence)
      }
      if (event.type === "content_snapshot" && typeof event.data.content === "string") row("content", event.data.content, false)
      if (event.type === "reasoning_snapshot" && typeof event.data.reasoning === "string") row("reasoning", event.data.reasoning, false)
      return output
    },
    rows: () => [...rows.values()],
    finish() {
      const output = [...rows.values()].map(({ tokenStream: _tokenStream, ...item }) => item.type === "thinking" && item.lifecycle?.status === "running"
        ? { ...item, lifecycle: { ...item.lifecycle, status: "completed" as const, finishedAtMs: Math.max(item.lifecycle.startedAtMs, Date.now()) } } : item)
      rows.clear()
      for (const item of output) if (item.id) rows.set(item.id, item)
      return output
    },
  }
}
