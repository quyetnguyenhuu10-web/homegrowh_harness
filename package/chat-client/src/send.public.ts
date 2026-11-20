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
  const recovered = new Set<string>()
  const retractions = new Map<string, () => void>()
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
      pending.set(entry.id, entry as RecoverableSend)
    }
  }
  const persist = () => store.setItem(key, JSON.stringify([...pending.values()]))
  const copy = (input: ChatInput & { conversationId: string }): RecoverableSend => ({
    id: input.id, conversationId: input.conversationId, text: input.text,
    ...(input.images?.length ? { images: input.images.map(image => ({ ...image })) } : {}),
    ...(input.mcpMentions?.length ? { mcpMentions: input.mcpMentions.map(item => ({ ...item })) } : {}),
  })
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
      retractions.set(input.id, retract)
      return (async () => {
        try {
          await deps.waitAccess(current.owner)
          await deps.request({ method: "open", conversationId: current.owner, viewId: current.viewId })
          const outcome = await deps.request({ method: "send", input })
          if (!object(outcome) || outcome.accepted !== true || outcome.sendId !== input.id) {
            if (input.images?.length && object(outcome) && outcome.accepted === false) {
              this.rejected(input.id)
              retract()
              retractions.delete(input.id)
              deps.clearStatus(current.owner, current.viewId)
              return false
            }
            throw error("send", "Host did not acknowledge this Send")
          }
          // The native terminal result still owns recovery. HTTP ACK only
          // finishes this Composer submission, not the Session.
          return !this.wasFailed(input.id)
        } catch (cause) {
          this.rejected(input.id)
          retract()
          retractions.delete(input.id)
          deps.clearStatus(current.owner, current.viewId)
          deps.report(cause)
          return false
        }
      })()
    },
    begin(input: ChatInput & { conversationId: string }) {
      const draft = copy(input)
      const existing = pending.get(input.id)
      if (existing) throw error("recovery", "Send ID already owned by recovery ledger")
      const old = [...pending].filter(([id, value]) =>
        value.conversationId === input.conversationId && recovered.has(id))
      for (const [id] of old) pending.delete(id)
      pending.set(input.id, draft)
      try { persist() }
      catch (cause) {
        pending.delete(input.id)
        for (const [id, value] of old) pending.set(id, value)
        throw cause
      }
      for (const [id] of old) recovered.delete(id)
      awaitingAck.add(input.id)
    },
    /** A rejected HTTP request leaves the Composer intact, but the durable
     * backup must survive an immediate renderer crash before the next Send. */
    rejected(id: string) {
      awaitingAck.delete(id)
      failed.delete(id)
      if (pending.has(id)) recovered.add(id)
    },
    wasFailed(id: string) {
      awaitingAck.delete(id)
      const value = failed.has(id)
      failed.delete(id)
      return value
    },
    /** Only native success deletes an accepted Send's recovery snapshot. */
    terminal(conversationId: string, id: string, status: "completed" | "failed",
      retractUserMessage = false) {
      const draft = pending.get(id)
      if (!draft || draft.conversationId !== conversationId) return
      if (status === "failed" && retractUserMessage) {
        retractions.get(id)?.()
        retractions.delete(id)
        const inComposer = awaitingAck.has(id)
        if (inComposer) failed.add(id)
        if (!recovered.has(id)) {
          recovered.add(id)
          if (!inComposer) onRecover(draft)
        }
      } else {
        // Only a native model_response_started (token/tool proof) owns its
        // user turn. An HTTP attempt or 401 does not.
        retractions.delete(id)
        pending.delete(id)
        recovered.delete(id)
        awaitingAck.delete(id)
        failed.delete(id)
        persist()
      }
    },
    /** A restarted UI lost its in-memory Send; if the Host no longer owns a
     * running Send, surface the draft rather than silently discarding it. */
    recoverOrphans(conversationId: string, activeSendIds: ReadonlySet<string>) {
      for (const draft of [...pending.values()]) {
        if (draft.conversationId !== conversationId || activeSendIds.has(draft.id)
          || recovered.has(draft.id)) continue
        recovered.add(draft.id)
        onRecover(draft)
      }
    },
    forgetConversation(conversationId: string) {
      for (const draft of pending.values())
        if (draft.conversationId === conversationId) {
          pending.delete(draft.id)
          recovered.delete(draft.id)
          awaitingAck.delete(draft.id)
          failed.delete(draft.id)
          retractions.delete(draft.id)
        }
      persist()
    },
  }
}
