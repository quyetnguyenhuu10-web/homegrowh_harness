import type { ChatInput, QueuedUserMessage } from "../protocol.public.js"

export type InterventionDraft = QueuedUserMessage

type OwnedDraft = { sendId: string; draft: InterventionDraft; attemptedNative: boolean }

function failure(operation: string, type: string, message: string, data: unknown[] = []) {
  return { source: "chat_workspace", operation, type, message, data, causes: [] }
}

/** One owner for the editable, non-durable composer queue. Native Session owns
 * accepted messages; a draft disappears only after request-inclusion proof.
 * All transitions are synchronous so concurrent renderer requests cannot
 * confirm or remove the same identity in conflicting states. */
export function createInterventionQueue(publish: (owner: string, drafts: InterventionDraft[]) => void) {
  const queues = new Map<string, Map<string, OwnedDraft>>()
  const committed = new Map<string, Map<string, string>>()

  const entries = (owner: string) => {
    let queue = queues.get(owner)
    if (!queue) { queue = new Map(); queues.set(owner, queue) }
    return queue
  }
  const snapshot = (owner: string): InterventionDraft[] =>
    [...(queues.get(owner)?.values() ?? [])].map(item => structuredClone(item.draft))
  const broadcast = (owner: string) => publish(owner, snapshot(owner))
  const find = (owner: string, draftId: string): OwnedDraft => {
    const entry = queues.get(owner)?.get(draftId)
    if (!entry) throw failure("confirm_draft", "state_error", "Draft is no longer queued",
      [{ conversationId: owner, draftId }])
    return entry
  }

  return {
    list: snapshot,
    add(input: ChatInput, owner: string, sendId: string): InterventionDraft {
      if (typeof input.id !== "string" || !input.id || Buffer.byteLength(input.id, "utf8") > 256
        || input.id.includes("\0") || typeof input.text !== "string" || !input.text.trim()
        || Buffer.byteLength(input.text, "utf8") > 65536 || input.text.includes("\0"))
        throw failure("queue_draft", "validation_error", "Draft requires a bounded ID and nonempty text")
      if (input.images?.length) throw failure("queue_draft", "validation_error",
        "Images cannot be injected into an active native Session")
      if (!input.items || typeof input.items !== "object" || Array.isArray(input.items))
        throw failure("queue_draft", "validation_error", "Draft selections are invalid")
      const queue = entries(owner)
      const existing = queue.get(input.id)
      if (existing) {
        if (existing.sendId !== sendId || existing.draft.text !== input.text
          || JSON.stringify(existing.draft.items) !== JSON.stringify(input.items))
          throw failure("queue_draft", "validation_error", "Draft ID is already assigned to different content")
        return structuredClone(existing.draft)
      }
      if (committed.get(owner)?.has(input.id))
        throw failure("queue_draft", "validation_error", "Draft ID has already been committed")
      if (queue.size >= 128) throw failure("queue_draft", "capacity_error", "Draft queue is full")
      const draft: InterventionDraft = { type: "send", id: input.id, conversationId: owner,
        text: input.text, items: structuredClone(input.items), status: "queued" }
      queue.set(draft.id, { sendId, draft, attemptedNative: false })
      broadcast(owner)
      return structuredClone(draft)
    },
    remove(owner: string, draftId: string, sendId: string): boolean {
      const entry = find(owner, draftId)
      if (entry.sendId !== sendId || entry.draft.status !== "queued")
        throw failure("remove_draft", "state_error", "A submitted draft cannot be removed")
      queues.get(owner)!.delete(draftId)
      broadcast(owner)
      return true
    },
    beginConfirm(owner: string, draftId: string, sendId: string): { draft: InterventionDraft; alreadySubmitting: boolean } {
      const entry = find(owner, draftId)
      if (entry.sendId !== sendId) throw failure("confirm_draft", "state_error", "Draft belongs to another Send")
      const alreadySubmitting = entry.draft.status === "submitting"
      if (!alreadySubmitting) {
        entry.attemptedNative = true
        entry.draft.status = "submitting"
        broadcast(owner)
      }
      return { draft: structuredClone(entry.draft), alreadySubmitting }
    },
    confirmFailed(owner: string, draftId: string, sendId: string): void {
      const entry = queues.get(owner)?.get(draftId)
      if (entry?.sendId !== sendId || entry.draft.status !== "submitting") return
      // Only used for a definitive *native command_failed* result. An
      // ambiguous transport/receipt error must leave the draft submitting,
      // because native may still prove it reached the following Request.
      entry.attemptedNative = false
      entry.draft.status = "queued"
      broadcast(owner)
    },
    forProof(owner: string, draftId: string, sendId: string): InterventionDraft | null {
      if (committed.get(owner)?.get(draftId) === sendId) return null
      const entry = find(owner, draftId)
      // A trustworthy native proof can overtake a delayed/lost command ACK.
      // Never discard that proof merely because an earlier ambiguous error
      // returned the draft to "queued". Only user-confirmed IDs are eligible.
      if (entry.sendId !== sendId || !entry.attemptedNative)
        throw failure("native_intervention", "protocol_error", "Uncorrelated native inclusion proof",
          [{ conversationId: owner, sendId, draftId }])
      return structuredClone(entry.draft)
    },
    accepted(owner: string, draftId: string, sendId: string): void {
      const entry = find(owner, draftId)
      if (entry.sendId !== sendId || !entry.attemptedNative)
        throw failure("native_intervention", "protocol_error", "Inclusion proof changed owner")
      let ids = committed.get(owner)
      if (!ids) { ids = new Map(); committed.set(owner, ids) }
      ids.set(draftId, sendId)
      queues.get(owner)!.delete(draftId)
      broadcast(owner)
    },
    clear(owner: string): void {
      if (!queues.has(owner) && !committed.has(owner)) return
      queues.delete(owner)
      committed.delete(owner)
      broadcast(owner)
    },
  }
}
