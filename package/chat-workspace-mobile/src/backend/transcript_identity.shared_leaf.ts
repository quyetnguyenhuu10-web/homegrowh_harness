// @shared-leaf-reason: Live transcript and durable display/history reconstruction must compute the same immutable user/text row IDs independently, without requiring the transcript parser or Session runtime.
// @shared-leaf-alternatives: Supplying IDs through a live transcript would break DB recovery after restart; duplicating hash logic in the history and projection readers would risk different identities for the same event.
import { createHash } from "node:crypto"

type Channel = "content" | "reasoning"

export function textRowId(owner: string, run: string, stream: string, channel: Channel): string {
  return `text-${createHash("sha256").update(JSON.stringify([owner, run, stream, channel])).digest("hex")}`
}

export const userRowId = (_owner: string, inputId: string) => inputId

export const sessionDurationRowId = (owner: string, sendId: string) =>
  `session-duration:${JSON.stringify([owner, sendId])}`

export function reference(event: { references: readonly { type: string; value: string }[] }, type: string) {
  return event.references.find(ref => ref.type === type)?.value
}
