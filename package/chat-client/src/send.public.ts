import type { ChatInput, McpMention, SendDispatch, RecoverableSend, RecoveryStorage, ChatSendOwner } from "./types.js"
import { clientError, object } from "./error.js"
export type { RecoverableSend } from "./types.js";

export type { SendDispatch } from "./types.js";

/** The Send owner alone serializes attached MCP references into native user
 * input. Human-authored Composer text and the recovery ledger remain intact. */
export function attachMcpReferences(text: string, mentions: readonly McpMention[] = []): string {
  if (!mentions.length) return text
  const references = mentions.map(server =>
    `- name: ${JSON.stringify(server.name)}; server_id: ${JSON.stringify(server.serverId)}`)
  return [text, "Attached MCP servers (name and server ID):", ...references].filter(Boolean).join("\n\n")
}

/** The renderer's only Send-recovery owner. Keep a small durable copy before
 * sending, then release it only on a terminal native success. HTTP acceptance
 * is not a terminal outcome, and a renderer crash must not erase the draft.
 * Image assets have already been uploaded: persist IDs, never File/blob URLs. */


/** The renderer's only Send-recovery owner. Keep a small durable copy before
 * sending, then release it only on a terminal native success. HTTP acceptance
 * is not a terminal outcome, and a renderer crash must not erase the draft.
 * Image assets have already been uploaded: persist IDs, never File/blob URLs. */
export function createChatSendOwner(store: RecoveryStorage,
  onRecover: (draft: RecoverableSend) => void, options: {
    storageKey?: string
    callingStatus?: string
    error?: typeof clientError
  } = {}): ChatSendOwner {
  const key = options.storageKey ?? "hh.chat_client.unsettled_sends.v1"
  const error = options.error ?? clientError
  const pending = new Map<string, RecoverableSend>()
  const failed = new Set<string>()
  const awaitingAck = new Set<string>()
  const uncertain = new Set<string>()
  const recovered = new Set<string>()
  const retractions = new Map<string, () => void>()
  const identity = (conversationId: string, id: string) => JSON.stringify([conversationId, id])
  const resolveIdentity = (id: string, conversationId?: string) => {
    if (conversationId !== undefined) return identity(conversationId, id)
    const matches = [...pending].filter(([, draft]) => draft.id === id)
    if (matches.length > 1) throw error("recovery", "Ambiguous Send ID; conversation identity is required")
    return matches[0]?.[0]
  }
  const saved = store.getItem(key)
  if (saved !== null) {
    let parsed: unknown
    try { parsed = JSON.parse(saved) }
    catch (cause) {
      // Capture this JSON API failure at its origin, including the original
      // payload and parser metadata, rather than flattening it into a string.
      throw { ...error("recovery", "Invalid persisted Send recovery JSON"), causes: [{
        source: "chat_client", operation: "JSON.parse", type: "protocol_error",
        message: cause instanceof Error ? cause.message : "JSON parsing failed",
        data: [{ body: saved, name: cause instanceof Error ? cause.name : typeof cause,
          stack: cause instanceof Error ? cause.stack : undefined }], causes: [],
      }] }
    }
    if (!Array.isArray(parsed)) throw error("recovery", "Invalid persisted Send recovery ledger")
    for (const entry of parsed) {
      if (!entry || typeof entry !== "object"
        || !("id" in entry) || typeof entry.id !== "string"
        || !("conversationId" in entry) || typeof entry.conversationId !== "string"
        || !("text" in entry) || typeof entry.text !== "string"
        || ("images" in entry && (!Array.isArray(entry.images)
          || !entry.images.every((image: unknown) => image && typeof image === "object"
            && "id" in image && typeof image.id === "string"
            && "mime" in image && typeof image.mime === "string"
            && "size" in image && typeof image.size === "number"))))
        throw error("recovery", "Invalid persisted Send recovery entry")
      const ownerKey = identity(entry.conversationId, entry.id)
      if (pending.has(ownerKey)) throw error("recovery", "Duplicate persisted Send recovery identity")
      const { dispatched, ...draft } = entry
      if (dispatched !== undefined && dispatched !== true)
        throw error("recovery", "Invalid persisted Send dispatch marker")
      pending.set(ownerKey, draft as RecoverableSend)
      if (dispatched === true) uncertain.add(ownerKey)
    }
  }
  const persist = () => store.setItem(key, JSON.stringify([...pending].map(([id, draft]) =>
    uncertain.has(id) ? { ...draft, dispatched: true } : draft)))
  const copy = (input: ChatInput & { conversationId: string }): RecoverableSend => ({
    id: input.id, conversationId: input.conversationId, text: input.text,
    ...(input.images?.length ? { images: input.images.map(image => ({ ...image })) } : {}),
    ...(input.mcpMentions?.length ? { mcpMentions: input.mcpMentions.map(item => ({ ...item })) } : {}),
  })
  const recover = (ownerKey: string, draft: RecoverableSend) => {
    if (recovered.has(ownerKey)) return
    onRecover(draft)
    recovered.add(ownerKey)
  }
  return {
    dispatch(input: ChatInput, deps: SendDispatch): boolean | Promise<boolean> {
      const current = deps.current()
      if (!current || input.conversationId !== current.owner) return false
      if (input.text.trim() === "/cancel") {
        const active = deps.running(current.owner)
        const retract = active ? deps.optimisticCancel(current.owner, active.sendId) : () => {}
        void deps.request({ method: "cancel", conversationId: current.owner })
          .catch(cause => { retract(); deps.report(cause) })
        return true
      }
      if (deps.isRunning(current.owner)) {
        // Intervention is text-only. An image must remain in the Composer,
        // never be silently discarded by the backend's queue_draft endpoint.
        if (input.images?.length) return false
        return (async () => {
          try {
            await deps.request({ method: "queue_draft", input: {
              id: input.id, conversationId: current.owner,
              text: input.mcpMentions?.length
                ? attachMcpReferences(input.text, input.mcpMentions) : input.text,
            } })
            return true
          } catch (cause) { deps.report(cause); return false }
        })()
      }
      // Keep a crash-recovery copy. The renderer inserts a provisional user
      // row immediately; the backend owns the Session's RAM and EOF checkpoint.
      try { this.begin({ ...input, conversationId: current.owner }) }
      catch (cause) { deps.report(cause); return false }
      deps.onNewSend(current.owner)
      deps.status(options.callingStatus ?? "Calling model")
      const retract = deps.optimistic(current.owner, input)
      const ownerKey = identity(current.owner, input.id)
      retractions.set(ownerKey, retract)
      deps.onPrepared?.()
      return (async () => {
        let dispatched = false
        try {
          await deps.waitAccess(current.owner)
          await deps.request({ method: "open", conversationId: current.owner, viewId: current.viewId })
          // If a terminal result already retracted this intent, never submit it again.
          if (failed.has(ownerKey)) return !this.wasFailed(input.id, current.owner)
          this.markDispatched(current.owner, input.id)
          dispatched = true
          const outcome = await deps.request({ method: "send", input })
          if (!object(outcome) || outcome.accepted !== true || outcome.sendId !== input.id) {
            if (object(outcome) && outcome.accepted === false && outcome.sendId === input.id) {
              this.terminal(current.owner, input.id, "failed", true)
              this.wasFailed(input.id, current.owner)
              deps.clearStatus(current.owner, current.viewId)
              return false
            }
            throw error("send", "Host did not acknowledge this Send")
          }
          // The native terminal result still owns recovery. HTTP ACK only
          // finishes this Composer submission, not the Session.
          return !this.wasFailed(input.id, current.owner)
        } catch (cause) {
          // An error before Send is definitely local. After dispatch, transport
          // failure/invalid receipt is ambiguous until authoritative terminal proof.
          if (!dispatched) this.terminal(current.owner, input.id, "failed", true)
          this.wasFailed(input.id, current.owner)
          deps.clearStatus(current.owner, current.viewId)
          deps.report(cause)
          return false
        }
      })()
    },
    begin(input: ChatInput & { conversationId: string }) {
      const draft = copy(input)
      const ownerKey = identity(input.conversationId, input.id)
      const existing = pending.get(ownerKey)
      if (existing) throw error("recovery", "Send ID already owned by recovery ledger")
      const old = [...pending].filter(([id, value]) =>
        value.conversationId === input.conversationId && recovered.has(id))
      for (const [id] of old) pending.delete(id)
      pending.set(ownerKey, draft)
      try { persist() }
      catch (cause) {
        pending.delete(ownerKey)
        for (const [id, value] of old) pending.set(id, value)
        throw cause
      }
      for (const [id] of old) recovered.delete(id)
      awaitingAck.add(ownerKey)
    },
    markDispatched(conversationId: string, id: string) {
      const ownerKey = identity(conversationId, id)
      if (!pending.has(ownerKey) || recovered.has(ownerKey) || uncertain.has(ownerKey))
        throw error("recovery", "Cannot dispatch an unowned or already dispatched Send")
      uncertain.add(ownerKey)
      try { persist() } catch (cause) { uncertain.delete(ownerKey); throw cause }
    },
    /** A rejected HTTP request leaves the Composer intact, but the durable
     * backup must survive an immediate renderer crash before the next Send. */
    rejected(id: string, conversationId?: string) {
      const ownerKey = resolveIdentity(id, conversationId)
      if (ownerKey === undefined) return
      awaitingAck.delete(ownerKey)
      failed.delete(ownerKey)
      uncertain.delete(ownerKey)
      persist()
      const draft = pending.get(ownerKey)
      if (draft) recover(ownerKey, draft)
    },
    wasFailed(id: string, conversationId?: string) {
      const ownerKey = resolveIdentity(id, conversationId)
      if (ownerKey === undefined) return false
      awaitingAck.delete(ownerKey)
      const value = failed.has(ownerKey)
      failed.delete(ownerKey)
      return value
    },
    /** Only native success deletes an accepted Send's recovery snapshot. */
    terminal(conversationId: string, id: string, status: "completed" | "failed",
      retractUserMessage = false) {
      const ownerKey = identity(conversationId, id)
      const draft = pending.get(ownerKey)
      if (!draft) return
      uncertain.delete(ownerKey)
      if (status === "failed" && retractUserMessage) {
        retractions.get(ownerKey)?.()
        retractions.delete(ownerKey)
        if (awaitingAck.has(ownerKey)) failed.add(ownerKey)
        recover(ownerKey, draft)
        persist()
      } else {
        // Only a native model_response_started (token/tool proof) owns its
        // user turn. An HTTP attempt or 401 does not.
        retractions.delete(ownerKey)
        pending.delete(ownerKey)
        recovered.delete(ownerKey)
        awaitingAck.delete(ownerKey)
        failed.delete(ownerKey)
        persist()
      }
    },
    /** A restarted UI lost its in-memory Send; if the Host no longer owns a
     * running Send, surface the draft rather than silently discarding it. */
    recoverOrphans(conversationId: string, activeSendIds: ReadonlySet<string>) {
      for (const [ownerKey, draft] of [...pending]) {
        if (draft.conversationId !== conversationId || activeSendIds.has(draft.id)
          || recovered.has(ownerKey) || awaitingAck.has(ownerKey) || uncertain.has(ownerKey)) continue
        recover(ownerKey, draft)
      }
    },
    forgetConversation(conversationId: string) {
      for (const [ownerKey, draft] of pending)
        if (draft.conversationId === conversationId) {
          pending.delete(ownerKey)
          recovered.delete(ownerKey)
          awaitingAck.delete(ownerKey)
          uncertain.delete(ownerKey)
          failed.delete(ownerKey)
          retractions.delete(ownerKey)
        }
      persist()
    },
  }
}
