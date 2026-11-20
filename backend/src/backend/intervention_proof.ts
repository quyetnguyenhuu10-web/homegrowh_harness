import type { ChatRenderItem, ConfirmedUserMessage } from "@hh/desktop-protocol/types"
import type { NativeUserEvent } from "./intervention_proof.contract.js";


/** Admission proof sees only the queue receipt, not its mutable implementation. */
type Queue = {
  forProof(owner: string, inputId: string, sendId: string):
    { id: string; text: string; confirmRequestId?: string } | null
  accepted(owner: string, draftId: string, sendId: string): void
}
type Proof = { conversationId: string; sendId: string; inputId: string; turnId: number | bigint }
export type { NativeUserEvent } from "./intervention_proof.contract.js";

function failure(message: string) {
  return { source: "chat_workspace", operation: "native_intervention", type: "protocol_error",
    message, data: [], causes: [] }
}

/** Native Request proof commits ONLY to the existing Session row RAM owner.
 * This ordered callback is awaited before the provider's next model event.
 * DB is a separate background follower of the existing Session event lane,
 * never an owner/ACK prerequisite for the live user row or the Session.
 */
export async function commitInterventionProof(queue: Queue, proof: Proof,
  expected: { conversationId: string; sendId: string; modelId: string; provider: string },
  io: {
    /** The ordinary render path: sessionRows.remember() -> renderer projection. */
    render(conversationId: string, row: ChatRenderItem): Promise<void>
    /** Submit through this Session's EXISTING event lane; do not await DB. */
    follow(event: NativeUserEvent): void
    persistenceError(cause: unknown): void
    nextSequence(): bigint
    /** Presentation-only receipt. Cannot affect Session admission or RAM. */
    confirmed?(draft: ConfirmedUserMessage, inclusion?: {
      confirmRequestId: string; sendId: string; nativeTurnId: string
    }): void
  }): Promise<void> {
  if (proof.conversationId !== expected.conversationId || proof.sendId !== expected.sendId)
    throw failure("Native Request proof has the wrong owner")
  const draft = queue.forProof(proof.conversationId, proof.inputId, proof.sendId)
  if (draft === null) return // Native replay of a proof already committed.
  const timestamp = io.nextSequence()

  // The native Request is the only admission proof. Commit the SAME user row
  // to the SINGLE timeline RAM owner; never wait for DB or flush a DB lane.
  await io.render(proof.conversationId, {
    id: draft.id, type: "user", inputId: draft.id, content: draft.text,
    timestampMs: Number(timestamp),
  })
  queue.accepted(proof.conversationId, draft.id, proof.sendId)
  try {
    io.confirmed?.({ id: draft.id, conversationId: proof.conversationId, text: draft.text },
      draft.confirmRequestId === undefined ? undefined : {
        confirmRequestId: draft.confirmRequestId, sendId: proof.sendId,
        nativeTurnId: String(proof.turnId),
      })
  } catch { /* A failed presentation notification cannot revoke native proof. */ }

  // Persistence observes that committed row through the already-existing
  // Session event lane. Its lag/failure cannot alter user row ownership,
  // produce a second bubble, or hold the provider's next delta hostage.
  try {
    io.follow({
    kind: "event", sequence: timestamp, timestamp_ms: timestamp,
    source: "host_desktop", level: 2, type: "user_message",
    references: [{ type: "conversation_id", value: proof.conversationId },
      { type: "input_id", value: draft.id }],
    data: { content: draft.text, input_id: draft.id,
      model_id: expected.modelId, provider: expected.provider,
      native_turn_id: String(proof.turnId) },
    })
  } catch (cause) {
    try { io.persistenceError(cause) } catch { /* DB follower errors never affect Session RAM. */ }
  }
}
