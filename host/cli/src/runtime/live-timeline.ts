import { projectedToolActivity, toolActivityFromResultEvent } from "./tool-activity.js"
import type { ConversationTimelineItem, ConversationTimelineMessage, RuntimeEvent, ToolActivity } from "./types.js"
import { objectValue } from "./value.js"

export type LiveTimelinePatch =
  | { kind: "insert"; index: number; item: ConversationTimelineItem }
  | { kind: "update"; index: number; item: ConversationTimelineItem }
  | { kind: "remove"; index: number; id: string }
  | { kind: "reset" }

function eventTime(event: RuntimeEvent) {
  const value = Number(event.timestamp_ms)
  return Number.isFinite(value) ? value : Date.now()
}

function streamId(event: RuntimeEvent) {
  return event.references.find((reference) => reference.type === "stream_id")?.value ?? "provider"
}

function mergeTool(existing: ToolActivity, next: ToolActivity): ToolActivity {
  const rank = { pending: 0, running: 1, completed: 2, error: 2 } as const
  return {
    ...existing,
    ...next,
    status: rank[next.status] >= rank[existing.status] ? next.status : existing.status,
    name: next.name === "tool" ? existing.name : next.name,
    input: Object.keys(next.input).length === 0 ? existing.input : next.input,
    metadata: next.metadata ?? existing.metadata,
    title: next.title ?? existing.title,
    output: next.output ?? existing.output,
    error: next.error ?? existing.error,
    rawError: next.rawError ?? existing.rawError,
    callPresent: Boolean(existing.callPresent || next.callPresent),
    resultPresent: next.resultPresent ?? existing.resultPresent,
  }
}

export class LiveTimelineReducer {
  #items: ConversationTimelineItem[] = []
  #patches: LiveTimelinePatch[] = []
  #turnId = ""
  #pendingAssistantId: string | null = null
  #activityIndex = 0
  #toolIdsByCallId = new Map<string, string>()
  #assistantByStream = new Map<string, string>()
  #compactionByStream = new Map<string, string>()

  get items() { return this.#items }

  drainPatches() {
    const patches = this.#patches
    this.#patches = []
    return patches
  }

  #insert(item: ConversationTimelineItem) {
    const index = this.#items.length
    this.#items.push(item)
    this.#patches.push({ kind: "insert", index, item })
  }

  #update(index: number, item: ConversationTimelineItem) {
    this.#items[index] = item
    this.#patches.push({ kind: "update", index, item })
  }

  #remove(index: number) {
    const item = this.#items[index]
    if (!item) return
    const id = item.type === "message" ? item.id ?? `message:${index}` : item.tool.id
    this.#items.splice(index, 1)
    this.#patches.push({ kind: "remove", index, id })
  }

  reset() {
    this.#items.length = 0
    this.#patches = [{ kind: "reset" }]
    this.#turnId = ""
    this.#pendingAssistantId = null
    this.#activityIndex = 0
    this.#toolIdsByCallId.clear()
    this.#assistantByStream.clear()
    this.#compactionByStream.clear()
  }

  beginTurn(id: string, content: string) {
    this.#turnId = id
    this.#pendingAssistantId = null
    this.#activityIndex = 0
    this.#toolIdsByCallId.clear()
    this.#assistantByStream.clear()
    this.#compactionByStream.clear()
    this.#insert({ type: "message", id: `${id}:user`, role: "user", content })
  }

  activity(label: string | null) {
    if (label === null) {
      if (!this.#pendingAssistantId) return
      const pendingId = this.#pendingAssistantId
      this.#pendingAssistantId = null
      const index = this.#items.findIndex((item) => item.type === "message" && item.id === pendingId)
      const pending = index >= 0 ? this.#items[index] : undefined
      if (pending?.type === "message" && !pending.content && !pending.reasoning) this.#remove(index)
      return
    }
    if (!this.#pendingAssistantId) {
      this.#pendingAssistantId = `${this.#turnId}:activity:${this.#activityIndex++}`
      this.#insert({
        type: "message",
        id: this.#pendingAssistantId,
        role: "assistant",
        content: "",
        activityLabel: label,
      })
      return
    }
    this.#replaceMessage(this.#pendingAssistantId, (message) => ({
      ...message,
      activityLabel: label,
    }))
  }

  #replaceMessage(id: string, update: (message: ConversationTimelineMessage) => ConversationTimelineMessage) {
    const index = this.#items.findIndex((item) => item.type === "message" && item.id === id)
    if (index < 0) return false
    const current = this.#items[index]
    if (current?.type !== "message") return false
    this.#update(index, update(current))
    return true
  }

  #assistantId(event: RuntimeEvent, responseId?: string) {
    const stream = streamId(event)
    const existing = this.#assistantByStream.get(stream)
    if (existing) return existing
    if (this.#pendingAssistantId) {
      const id = this.#pendingAssistantId
      this.#pendingAssistantId = null
      this.#assistantByStream.set(stream, id)
      return id
    }
    const id = `${this.#turnId}:assistant:${responseId ?? stream}`
    this.#assistantByStream.set(stream, id)
    this.#insert({ type: "message", id, role: "assistant", content: "" })
    return id
  }

  #finishAssistant(stream: string, endedAt: number) {
    const id = this.#assistantByStream.get(stream)
    if (!id) return
    this.#replaceMessage(id, (message) => message.reasoning && !message.reasoningDone
      ? { ...message, reasoningDone: true, reasoningEndedAt: endedAt }
      : message)
  }

  #upsertTool(activity: ToolActivity) {
    const scoped = activity
    if (scoped.callId) this.#toolIdsByCallId.set(scoped.callId, scoped.id)
    const index = this.#items.findIndex((item) => item.type === "tool" && (
      scoped.callId ? item.tool.callId === scoped.callId : item.tool.id === scoped.id
    ))
    if (index < 0) {
      this.#insert({ type: "tool", tool: scoped })
      return
    }
    const current = this.#items[index]
    if (current?.type !== "tool") return
    this.#update(index, { type: "tool", tool: mergeTool(current.tool, scoped) })
  }

  tool(activity: ToolActivity) {
    this.activity(null)
    const last = this.#items[this.#items.length - 1]
    if (last?.type === "message" && last.role === "assistant" && last.reasoning && !last.reasoningDone) {
      this.#replaceMessage(last.id ?? "", (message) => ({
        ...message,
        reasoningDone: true,
        reasoningEndedAt: Date.now(),
      }))
    }
    const scoped = activity.callId
      ? { ...activity, id: this.#toolIdsByCallId.get(activity.callId) ?? `${this.#turnId}:${activity.id}` }
      : { ...activity, id: `${this.#turnId}:${activity.id}` }
    this.#upsertTool(scoped)
  }

  event(event: RuntimeEvent) {
    const data = objectValue(event.data)
    const stream = streamId(event)
    const time = eventTime(event)

    if (event.source === "session_runtime") {
      if (event.type === "ready") {
        this.activity("Runtime ready…")
        return
      }
      if (event.type === "command_finished") {
        const command = typeof data?.command === "string" ? data.command : ""
        if (command === "register_session") this.activity("Session registered…")
        else if (command === "declare_request") this.activity("Request declared…")
        else if (command === "start_request") this.activity("Request started…")
        return
      }
      if (event.type === "command_failed") {
        this.activity(null)
        return
      }
    }

    if (event.source === "provider" && data?.phase === "summary") {
      this.activity(null)
      let id = this.#compactionByStream.get(stream)
      if (!id) {
        id = `${this.#turnId}:compaction:${stream}`
        this.#compactionByStream.set(stream, id)
        this.#upsertTool({
          id,
          name: "compaction",
          input: {},
          status: "running",
          title: "Compacting context",
          callPresent: true,
        })
      }
      if (event.type === "finished") {
        this.#upsertTool({
          id,
          name: "compaction",
          input: {},
          status: "completed",
          title: "Context compacted",
          callPresent: true,
        })
      } else if (event.type === "failed") {
        this.#upsertTool({
          id,
          name: "compaction",
          input: {},
          status: "error",
          title: "Compaction failed",
          error: typeof objectValue(data.error)?.message === "string"
            ? String(objectValue(data.error)?.message)
            : "Compaction failed",
          rawError: data.error,
          callPresent: true,
        })
      }
      return
    }

    if (event.source === "provider" && data?.phase === "request") {
      if (event.type === "data" && typeof data.raw === "string" && data.raw !== "[DONE]") {
        try {
          const root = objectValue(JSON.parse(data.raw))
          if (!Array.isArray(root?.choices)) return
          const responseId = typeof root.id === "string" ? root.id : undefined
          const id = this.#assistantId(event, responseId)
          for (const rawChoice of root.choices) {
            const choice = objectValue(rawChoice)
            const delta = objectValue(choice?.delta)
            if (!delta) continue
            if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) {
              this.#replaceMessage(id, (message) => ({
                ...message,
                activityLabel: undefined,
                reasoning: (message.reasoning ?? "") + delta.reasoning_content,
                reasoningDone: false,
                reasoningStartedAt: message.reasoningStartedAt ?? time,
                reasoningEndedAt: undefined,
              }))
            }
            if (typeof delta.content === "string" && delta.content.length > 0) {
              this.#replaceMessage(id, (message) => ({
                ...message,
                activityLabel: undefined,
                content: message.content + delta.content,
                ...(message.reasoning && !message.reasoningDone
                  ? { reasoningDone: true, reasoningEndedAt: time }
                  : {}),
              }))
            }
          }
        } catch {
        }
      } else if (event.type === "finished" || event.type === "failed") {
        this.activity(null)
        this.#finishAssistant(stream, time)
      }
      return
    }

    if (event.source === "sessions" && (event.type === "tool_delta" || event.type === "tool_ready")) {
      this.activity(null)
      const activity = data ? projectedToolActivity(data, "pending", this.#toolIdsByCallId) : null
      if (activity) this.tool(activity)
      return
    }

    if (event.source === "sessions" && (event.type === "request_finished" || event.type === "request_failed")) {
      this.activity(null)
      return
    }

    if (event.source === "sessions" && event.type === "tool_result") {
      const activity = toolActivityFromResultEvent(event)
      if (!activity) return
      const id = activity.callId ? this.#toolIdsByCallId.get(activity.callId) ?? activity.id : activity.id
      this.tool({ ...activity, id })
    }
  }

  finishTurn() {
    const endedAt = Date.now()
    for (let index = 0; index < this.#items.length; index += 1) {
      const item = this.#items[index]
      if (item?.type !== "message" || !item.reasoning || item.reasoningDone) continue
      this.#update(index, { ...item, reasoningDone: true, reasoningEndedAt: endedAt })
    }
    this.activity(null)
    this.#pendingAssistantId = null
  }
}
