import { latestHistorySnapshot } from "./conversation.js"
import { projectedToolActivity, toolActivityFromCall, toolActivityFromResultEvent } from "./tool-activity.js"
import type { ConversationTimelineItem, ConversationTimelineMessage, RuntimeEvent, ToolActivity } from "./types.js"
import { objectValue } from "./value.js"

function eventTime(event: RuntimeEvent) {
  const value = Number(event.timestamp_ms)
  return Number.isFinite(value) ? value : Date.now()
}

function eventIdentity(event: RuntimeEvent) {
  const streamId = event.references.find((reference) => reference.type === "stream_id")?.value
  if (streamId) return `stream:${streamId}`
  return String(event.row_position ?? event.sequence)
}

function userMessages(history: unknown[]) {
  const result: string[] = []
  for (const raw of history) {
    const message = objectValue(raw)
    if (message?.role === "user" && typeof message.content === "string") result.push(message.content)
  }
  return result
}

function assistantAtEnd(items: ConversationTimelineItem[]) {
  const last = items[items.length - 1]
  return last?.type === "message" && last.role === "assistant" ? last : null
}

function ensureAssistant(
  items: ConversationTimelineItem[],
  event: RuntimeEvent,
  segmentId: string,
  responseId?: string,
): ConversationTimelineMessage {
  const existing = assistantAtEnd(items)
  if (existing) return existing
  const next: ConversationTimelineMessage = {
    type: "message",
    id: `assistant:${responseId ? `response:${responseId}` : `${segmentId}:${eventIdentity(event)}`}`,
    role: "assistant",
    content: "",
  }
  items.push(next)
  return next
}

function finishReasoning(items: ConversationTimelineItem[], time: number) {
  const assistant = assistantAtEnd(items)
  if (!assistant?.reasoning || assistant.reasoningDone) return
  assistant.reasoningDone = true
  assistant.reasoningEndedAt = time
}

function mergeTool(existing: ToolActivity, activity: ToolActivity): ToolActivity {
  const rank = { pending: 0, running: 1, completed: 2, error: 2 } as const
  return {
    ...existing,
    ...activity,
    status: rank[activity.status] >= rank[existing.status] ? activity.status : existing.status,
    name: activity.name === "tool" ? existing.name : activity.name,
    input: Object.keys(activity.input).length === 0 ? existing.input : activity.input,
    metadata: activity.metadata ?? existing.metadata,
    title: activity.title ?? existing.title,
    output: activity.output ?? existing.output,
    error: activity.error ?? existing.error,
    rawError: activity.rawError ?? existing.rawError,
    callPresent: Boolean(existing.callPresent || activity.callPresent),
    resultPresent: activity.resultPresent ?? existing.resultPresent,
  }
}

function upsertTool(items: ConversationTimelineItem[], activity: ToolActivity) {
  const index = items.findIndex((item) => item.type === "tool" && item.tool.id === activity.id)
  if (index < 0) {
    items.push({ type: "tool", tool: activity })
    return
  }
  const item = items[index]
  if (item?.type === "tool") items[index] = { type: "tool", tool: mergeTool(item.tool, activity) }
}

function providerDelta(event: RuntimeEvent) {
  if (event.source !== "provider" || event.type !== "data") return []
  const data = objectValue(event.data)
  if (data?.phase !== "request" || typeof data.raw !== "string" || data.raw === "[DONE]") return []
  try {
    const root = objectValue(JSON.parse(data.raw))
    if (!Array.isArray(root?.choices)) return []
    const responseId = typeof root.id === "string" ? root.id : undefined
    return root.choices.flatMap((rawChoice) => {
      const choice = objectValue(rawChoice)
      const delta = objectValue(choice?.delta)
      return delta ? [{ delta, responseId }] : []
    })
  } catch {
    return []
  }
}

function projectSegment(events: RuntimeEvent[], segmentId: string) {
  const result: ConversationTimelineItem[] = []
  const toolIdsByCallId = new Map<string, string>()
  const compactionIdsByStream = new Map<string, string>()

  for (const event of events) {
    const time = eventTime(event)
    const eventData = objectValue(event.data)
    if (event.source === "provider" && eventData?.phase === "summary") {
      const stream = event.references.find((reference) => reference.type === "stream_id")?.value ?? "provider"
      let id = compactionIdsByStream.get(stream)
      if (!id) {
        id = `compaction:${segmentId}:${stream}`
        compactionIdsByStream.set(stream, id)
      }
      if (event.type === "started" || event.type === "data") {
        upsertTool(result, {
          id,
          name: "compaction",
          input: {},
          status: "running",
          title: "Compacting context",
          callPresent: true,
        })
      } else if (event.type === "finished") {
        upsertTool(result, {
          id,
          name: "compaction",
          input: {},
          status: "completed",
          title: "Context compacted",
          callPresent: true,
        })
      } else if (event.type === "failed") {
        upsertTool(result, {
          id,
          name: "compaction",
          input: {},
          status: "error",
          title: "Compaction failed",
          error: typeof objectValue(eventData.error)?.message === "string"
            ? String(objectValue(eventData.error)?.message)
            : "Compaction failed",
          rawError: eventData.error,
          callPresent: true,
        })
      }
      continue
    }
    const deltas = providerDelta(event)
    for (const { delta, responseId } of deltas) {
      if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) {
        const assistant = ensureAssistant(result, event, segmentId, responseId)
        assistant.reasoning = (assistant.reasoning ?? "") + delta.reasoning_content
        assistant.reasoningDone = false
        assistant.reasoningStartedAt ??= time
        delete assistant.reasoningEndedAt
      }
      if (typeof delta.content === "string" && delta.content.length > 0) {
        const assistant = ensureAssistant(result, event, segmentId, responseId)
        if (assistant.reasoning && !assistant.reasoningDone) {
          assistant.reasoningDone = true
          assistant.reasoningEndedAt = time
        }
        assistant.content += delta.content
      }
    }

    if (event.source === "provider" && event.type === "finished") {
      const data = objectValue(event.data)
      if (data?.phase === "request") finishReasoning(result, time)
      continue
    }

    if (event.source === "sessions" && (event.type === "tool_delta" || event.type === "tool_ready")) {
      finishReasoning(result, time)
      const data = objectValue(event.data)
      const activity = data ? projectedToolActivity(data, "pending", toolIdsByCallId) : null
      if (activity) upsertTool(result, activity)
      continue
    }

    if (event.source === "sessions" && event.type === "tool_call") {
      finishReasoning(result, time)
      const data = objectValue(event.data)
      const activity = data && Object.hasOwn(data, "tool_call")
        ? toolActivityFromCall(data.tool_call, "running")
        : null
      if (activity) {
        const id = activity.callId ? toolIdsByCallId.get(activity.callId) ?? activity.id : activity.id
        upsertTool(result, { ...activity, id })
      }
      continue
    }

    if (event.source === "sessions" && event.type === "tool_result") {
      const activity = toolActivityFromResultEvent(event)
      if (activity) {
        const id = activity.callId ? toolIdsByCallId.get(activity.callId) ?? activity.id : activity.id
        upsertTool(result, { ...activity, id })
      }
    }
  }

  if (events.length > 0) finishReasoning(result, eventTime(events[events.length - 1]!))
  return result
}

export function projectConversationTimeline(events: RuntimeEvent[]): ConversationTimelineItem[] {
  const result: ConversationTimelineItem[] = []
  let segment: RuntimeEvent[] = []

  for (const event of events) {
    if (event.source !== "host_cli" || event.type !== "history_snapshot") {
      segment.push(event)
      continue
    }

    const explicitUsers = segment.flatMap((candidate) => {
      if (candidate.source !== "host_cli" || candidate.type !== "user_message") return []
      const data = objectValue(candidate.data)
      if (typeof data?.content !== "string") return []
      return [{
        type: "message" as const,
        id: typeof data.id === "string" ? `${data.id}:user` : `user:${eventIdentity(candidate)}`,
        role: "user" as const,
        content: data.content,
      }]
    })
    if (explicitUsers.length > 0) {
      result.push(...explicitUsers)
    } else {
      const snapshot = latestHistorySnapshot([event])
      const users = snapshot?.history ? userMessages(snapshot.history) : []
      const currentUser = users[users.length - 1]
      if (currentUser !== undefined) {
        result.push({
          type: "message",
          id: `user:${eventIdentity(event)}`,
          role: "user",
          content: currentUser,
        })
      }
    }
    result.push(...projectSegment(segment, `segment:${String(event.row_position ?? event.sequence)}`))
    segment = []
  }

  return result
}

export function trimTimelineToTurns(
  items: ConversationTimelineItem[],
  maxTurns = 25,
): ConversationTimelineItem[] {
  if (maxTurns <= 0) return []
  let remaining = maxTurns
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!
    const weight = item.type === "tool"
      ? (item.tool.callPresent === false ? 0 : 1) + (item.tool.resultPresent ? 1 : 0)
      : 1
    if (weight <= remaining) {
      remaining -= weight
      if (remaining === 0) return items.slice(index)
      continue
    }
    if (item.type === "tool" && item.tool.resultPresent && remaining === 1) {
      const partial: ConversationTimelineItem = {
        type: "tool",
        tool: { ...item.tool, callPresent: false, resultPresent: true },
      }
      return [
        partial,
        ...items.slice(index + 1),
      ]
    }
    return items.slice(index + 1)
  }
  return items
}

type LogicalTimelineItem = ConversationTimelineItem

function expandTimeline(items: ConversationTimelineItem[]): LogicalTimelineItem[] {
  const expanded: LogicalTimelineItem[] = []
  for (const item of items) {
    if (item.type !== "tool") {
      expanded.push(item)
      continue
    }
    if (item.tool.callPresent !== false) {
      expanded.push({
        type: "tool",
        tool: { ...item.tool, callPresent: true, resultPresent: false },
      })
    }
    if (item.tool.resultPresent) {
      expanded.push({
        type: "tool",
        tool: { ...item.tool, callPresent: false, resultPresent: true },
      })
    }
  }
  return expanded
}

function compactTimeline(items: LogicalTimelineItem[]): ConversationTimelineItem[] {
  const compacted: ConversationTimelineItem[] = []
  for (const item of items) {
    const previous = compacted[compacted.length - 1]
    if (
      item.type === "tool"
      && previous?.type === "tool"
      && previous.tool.id === item.tool.id
    ) {
      compacted[compacted.length - 1] = {
        type: "tool",
        tool: mergeTool(previous.tool, item.tool),
      }
      continue
    }
    compacted.push(item)
  }
  return compacted
}

export function sliceTimelineWindow(
  items: ConversationTimelineItem[],
  offsetFromTail: number,
  maxTurns: number,
): ConversationTimelineItem[] {
  if (maxTurns <= 0) return []
  const expanded = expandTimeline(items)
  const end = Math.max(0, expanded.length - Math.max(0, offsetFromTail))
  const start = Math.max(0, end - maxTurns)
  return compactTimeline(expanded.slice(start, end))
}

export function timelineLogicalTurnCount(items: ConversationTimelineItem[]) {
  return expandTimeline(items).length
}

export function timelineItemId(item: ConversationTimelineItem) {
  if (item.type === "tool") return `timeline:tool:${item.tool.callId ?? item.tool.id}`
  return `timeline:message:${item.id ?? `${item.role}:${item.content.slice(0, 48)}`}`
}

export function toolInputFromEvents(events: RuntimeEvent[], callId: string) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!
    if (event.source !== "sessions" || !["tool_call", "tool_ready", "tool_delta"].includes(event.type)) continue
    const data = objectValue(event.data)
    if (!data || !Object.hasOwn(data, "tool_call")) continue
    const activity = toolActivityFromCall(data.tool_call, "completed")
    if (activity?.callId === callId) return activity.input
  }
  return null
}
