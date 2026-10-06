import { objectValue } from "./value.js"
import type { RuntimeEvent, ToolActivity } from "./runtime.js"

function toolInput(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value)
      return objectValue(parsed) ?? {}
    } catch {
      return {}
    }
  }
  return objectValue(value) ?? {}
}

export function toolActivityFromCall(call: unknown, status: ToolActivity["status"]): ToolActivity | null {
  const root = objectValue(call)
  const fn = objectValue(root?.function)
  if (!root || !fn) return null
  const callId = typeof root.id === "string" ? root.id : undefined
  const name = typeof fn.name === "string" && fn.name.length > 0 ? fn.name : "tool"
  const rawInput = typeof fn.arguments === "string" ? fn.arguments : undefined
  return {
    id: callId ?? "tool",
    ...(callId ? { callId } : {}),
    name,
    input: toolInput(fn.arguments),
    ...(rawInput === undefined ? {} : { rawInput }),
    status,
    callPresent: true,
  }
}

export function toolActivityFromResultEvent(event: RuntimeEvent): ToolActivity | null {
  const data = objectValue(event.data)
  const result = objectValue(data?.result)
  const callId = typeof data?.call_id === "string"
    ? data.call_id
    : typeof result?.tool_call_id === "string" ? result.tool_call_id : undefined
  if (!callId || typeof result?.content !== "string") return null

  let envelope: Record<string, unknown> | null = null
  try { envelope = objectValue(JSON.parse(result.content)) } catch {}

  const definition = objectValue(envelope?.tool)
  const definitionFunction = objectValue(definition?.function)
  const name = typeof envelope?.tool === "string"
    ? envelope.tool
    : typeof definitionFunction?.name === "string" ? definitionFunction.name : "tool"
  const resultItems = Array.isArray(envelope?.results)
    ? envelope.results.flatMap((value) => objectValue(value) ? [objectValue(value)!] : [])
    : []
  const resultItem = resultItems[0] ?? null
  const failed = envelope?.ok === false || resultItems.some((item) => item.ok === false)
  const itemError = objectValue(resultItem?.error)
  const value = objectValue(resultItem?.value)
  const valueMetadata = objectValue(value?.metadata)
  const editMetadata = name === "edit_file" && resultItems.length > 0
    ? {
        edit_succeeded: !failed && resultItems.every((item) => item.ok === true),
        edit_applied: resultItems.filter((item) => item.ok === true).length,
      }
    : undefined
  const metadata = valueMetadata || editMetadata
    ? { ...(valueMetadata ?? {}), ...(editMetadata ?? {}) }
    : undefined
  const error = failed
    ? typeof itemError?.message === "string" ? itemError.message : "Tool execution failed"
    : undefined

  return {
    id: callId,
    callId,
    name,
    input: {},
    status: failed ? "error" : "completed",
    ...(typeof value?.title === "string" ? { title: value.title } : {}),
    ...(typeof value?.output === "string" ? { output: value.output } : {}),
    ...(metadata ? { metadata } : {}),
    ...(error ? { error } : {}),
    ...(failed ? { rawError: itemError ?? event.data } : {}),
    callPresent: false,
    resultPresent: true,
  }
}

function stableToolId(turnId: unknown, toolIndex: unknown) {
  return `turn:${String(turnId)}:tool:${String(toolIndex)}`
}

export function projectedToolActivity(
  data: Record<string, unknown>,
  status: ToolActivity["status"],
  callIds: Map<string, string>,
): ToolActivity | null {
  if (!Object.hasOwn(data, "tool_call") || !Object.hasOwn(data, "turn_id") || !Object.hasOwn(data, "tool_index")) return null
  const activity = toolActivityFromCall(data.tool_call, status)
  if (!activity) return null
  const id = stableToolId(data.turn_id, data.tool_index)
  if (activity.callId) callIds.set(activity.callId, id)
  return { ...activity, id }
}
