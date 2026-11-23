type InterventionInput = { id: string; text: string; conversationId: string }

export type InterventionDraft = InterventionInput & { type: "intervention"; status: "queued" | "submitting" }

function utf8Bytes(value: string): number {
  let bytes = 0
  for (const character of value) {
    const code = character.codePointAt(0)!
    bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4
  }
  return bytes
}

type OwnedDraft = { sendId: string; draft: InterventionDraft; attemptedNative: boolean;
  manuallySubmitted: boolean; automaticFrom?: string;
  /** Undefined = never confirmed; null = legacy no-ID confirmation. */
  confirmationIdentity?: string | null }

function failure(operation: string, type: string, message: string, data: unknown[] = []) {
  return { source: "chat_workspace", operation, type, message, data, causes: [] }
}
/** Native queue validates too: callers besides DesktopRequest may invoke it. */
function validConfirmationId(value: unknown): value is string {
  if (typeof value !== "string" || !value.length || value.length > 256
    || utf8Bytes(value) > 256) return false
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index)
    if (unit <= 31 || unit >= 127 && unit <= 159) return false
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(++index)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return false
  }
  return true
}

/** One owner for the editable, non-durable composer queue. Native Session owns
 * manually submitted messages; those leave only after request-inclusion proof.
 * Untouched text can instead transfer to a normal Send after terminal handoff.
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
    [...(queues.get(owner)?.values() ?? [])].map(item => ({ ...item.draft }))
  const broadcast = (owner: string) => publish(owner, snapshot(owner))
  const find = (owner: string, draftId: string): OwnedDraft => {
    const entry = queues.get(owner)?.get(draftId)
    if (!entry) throw failure("confirm_draft", "state_error", "Draft is no longer queued",
      [{ conversationId: owner, draftId }])
    return entry
  }

  return {
    list: snapshot,
    add(input: InterventionInput, owner: string, sendId: string): InterventionDraft {
      if (typeof input.id !== "string" || !input.id)
        throw failure("queue_draft", "validation_error", "Draft ID must be a nonempty string",
          [{ field: "id", reason: "required" }])
      const idBytes = utf8Bytes(input.id)
      if (idBytes > 256 || input.id.includes("\0"))
        throw failure("queue_draft", "validation_error", "Draft ID must be at most 256 UTF-8 bytes and contain no NUL",
          [{ field: "id", reason: idBytes > 256 ? "too_large" : "nul_character", actualBytes: idBytes, maxBytes: 256 }])
      if (typeof input.text !== "string" || !input.text.trim())
        throw failure("queue_draft", "validation_error", "Draft text must be nonempty",
          [{ field: "text", reason: "required" }])
      const textBytes = utf8Bytes(input.text)
      if (textBytes > 65536)
        throw failure("queue_draft", "validation_error", "Draft text exceeds the 65536-byte UTF-8 limit; shorten it before queuing",
          [{ field: "text", reason: "too_large", actualBytes: textBytes, maxBytes: 65536 }])
      if (input.text.includes("\0"))
        throw failure("queue_draft", "validation_error", "Draft text must not contain NUL characters",
          [{ field: "text", reason: "nul_character" }])
      if ("items" in input || "images" in input || "type" in input)
        throw failure("queue_draft", "validation_error", "Intervention accepts identity and text only")
      const queue = entries(owner)
      const existing = queue.get(input.id)
      if (existing) {
        if (existing.sendId !== sendId || existing.draft.text !== input.text)
          throw failure("queue_draft", "validation_error", "Draft ID is already assigned to different content")
        return ({ ...existing.draft })
      }
      if (committed.get(owner)?.has(input.id))
        throw failure("queue_draft", "validation_error", "Draft ID has already been committed")
      if (queue.size >= 128) throw failure("queue_draft", "capacity_error", "Draft queue is full")
      const draft: InterventionDraft = { type: "intervention", id: input.id, conversationId: owner,
        text: input.text, status: "queued" }
      queue.set(draft.id, { sendId, draft, attemptedNative: false, manuallySubmitted: false })
      broadcast(owner)
      return ({ ...draft })
    },
    remove(owner: string, draftId: string, sendId: string): boolean {
      const entry = find(owner, draftId)
      if (entry.sendId !== sendId || entry.draft.status !== "queued")
        throw failure("remove_draft", "state_error", "A submitted draft cannot be removed")
      queues.get(owner)!.delete(draftId)
      broadcast(owner)
      return true
    },
    edit(owner: string, draftId: string, text: string, sendId: string): InterventionDraft {
      const entry = queues.get(owner)?.get(draftId)
      if (!entry || entry.sendId !== sendId || entry.draft.status !== "queued")
        throw failure("edit_draft", "state_error", "Draft is no longer editable",
          [{ conversationId: owner, draftId }])
      if (typeof text !== "string" || !text.trim() || utf8Bytes(text) > 65536
        || text.includes("\0"))
        throw failure("edit_draft", "validation_error", "Draft text must be nonempty and at most 65536 bytes")
      if (entry.draft.text !== text) {
        entry.draft.text = text
        broadcast(owner)
      }
      return ({ ...entry.draft })
    },
    beginConfirm(owner: string, draftId: string, sendId: string, requestId?: string):
      { draft: InterventionDraft; alreadySubmitting: boolean } {
      if (requestId !== undefined && !validConfirmationId(requestId))
        throw failure("confirm_draft", "validation_error", "Confirmation request ID is invalid")
      const entry = find(owner, draftId)
      if (entry.sendId !== sendId) throw failure("confirm_draft", "state_error", "Draft belongs to another Send")
      if (entry.automaticFrom !== undefined)
        throw failure("confirm_draft", "state_error", "Draft is being sent as a new user turn")
      const identity = requestId ?? null
      if (entry.confirmationIdentity !== undefined && entry.confirmationIdentity !== identity)
        throw failure("confirm_draft", "identity_mismatch", "Draft confirmation already belongs to another request")
      // Fence the identity synchronously BEFORE Native enqueue or its HTTP ACK.
      entry.confirmationIdentity = identity
      entry.manuallySubmitted = true
      const alreadySubmitting = entry.draft.status === "submitting"
      if (!alreadySubmitting) {
        entry.attemptedNative = true
        entry.draft.status = "submitting"
        broadcast(owner)
      }
      return { draft: ({ ...entry.draft }), alreadySubmitting }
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
    forProof(owner: string, draftId: string, sendId: string):
      (InterventionDraft & { confirmRequestId?: string }) | null {
      if (committed.get(owner)?.get(draftId) === sendId) return null
      const entry = find(owner, draftId)
      // A trustworthy native proof can overtake a delayed/lost command ACK.
      // Never discard that proof merely because an earlier ambiguous error
      // returned the draft to "queued". Only user-confirmed IDs are eligible.
      if (entry.sendId !== sendId || !entry.attemptedNative)
        throw failure("native_intervention", "protocol_error", "Uncorrelated native inclusion proof",
          [{ conversationId: owner, sendId, draftId }])
      return { ...({ ...entry.draft }),
        ...(typeof entry.confirmationIdentity === "string"
          ? { confirmRequestId: entry.confirmationIdentity } : {}) }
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
    /** An admitted normal Send owns the remaining editable drafts too. */
    bindUnsent(owner: string, sendId: string): void {
      for (const entry of queues.get(owner)?.values() ?? [])
        if (!entry.manuallySubmitted && entry.draft.status === "queued") entry.sendId = sendId
    },
    /** Called only after native release + RAM handoff. Reserve ONE untouched
     * draft for a normal Send; the rest stay editable FIFO under that Send. */
    prepareNextSend(owner: string, finishedSendId: string): InterventionDraft | null {
      const queue = queues.get(owner)
      if (!queue) return null
      for (const [id, entry] of queue) {
        if (entry.sendId === finishedSendId && (entry.manuallySubmitted || entry.draft.status === "submitting"))
          queue.delete(id)
      }
      const proofs = committed.get(owner)
      if (proofs) {
        for (const [id, sendId] of proofs) if (sendId === finishedSendId) proofs.delete(id)
        if (!proofs.size) committed.delete(owner)
      }
      const next = [...queue.values()].find(entry => !entry.manuallySubmitted && entry.draft.status === "queued")
      if (!next) { if (!queue.size) queues.delete(owner); broadcast(owner); return null }
      next.automaticFrom = finishedSendId
      next.draft.status = "submitting"
      for (const entry of queue.values())
        if (!entry.manuallySubmitted) entry.sendId = next.draft.id
      try { broadcast(owner) }
      catch (cause) {
        // No Send has been admitted yet; a failed publication must not strand
        // an untouched prompt in submitting state without an owner.
        delete next.automaticFrom
        next.draft.status = "queued"
        for (const entry of queue.values())
          if (!entry.manuallySubmitted && entry.sendId === next.draft.id) entry.sendId = finishedSendId
        throw cause
      }
      return ({ ...next.draft })
    },
    /** Admission transfers this identity to the ordinary Send lifecycle, NOT
     * to the intervention proof lane. Never fabricate draft_confirmed. */
    finishNextSend(owner: string, draftId: string): void {
      const queue = queues.get(owner)
      const entry = queue?.get(draftId)
      if (entry?.automaticFrom === undefined) return
      queue!.delete(draftId)
      broadcast(owner)
    },
    /** A failed admission retains every untouched prompt; there is no retry. */
    failNextSend(owner: string, draftId: string): void {
      const entry = queues.get(owner)?.get(draftId)
      if (entry?.automaticFrom === undefined) return
      const previous = entry.automaticFrom
      delete entry.automaticFrom
      entry.draft.status = "queued"
      for (const item of queues.get(owner)!.values())
        if (!item.manuallySubmitted && item.sendId === draftId) item.sendId = previous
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
