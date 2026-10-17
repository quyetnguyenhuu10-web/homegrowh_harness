import type { ChatRenderItem, MutableChatRenderBuffer, ToolLifecycle } from "./types.js"

export type ThinkingHandle = {
  readonly id: string
  /** Replace the visible thinking content with the latest snapshot. */
  update(content: string): boolean
  /** Freeze duration using the completion time, without creating another row. */
  finish(content?: string, finishedAtMs?: number): boolean
}

let nextThinkingToken = 0

/** Own one thinking row across streaming content updates and completion. */
export function createThinkingHandle(
  buffer: MutableChatRenderBuffer,
  id: string,
  startedAtMs = Date.now(),
): ThinkingHandle {
  if (!id.trim()) throw new Error("Thinking handle requires a non-empty row ID")
  if (!Number.isFinite(startedAtMs) || startedAtMs < 0) throw new RangeError("Invalid thinking start time")
  if (buffer.snapshot().some(item => item.id === id)) throw new Error("Thinking row ID already exists")

  const token = ++nextThinkingToken
  const lifecycle: ToolLifecycle = { status: "running", startedAtMs, token }
  buffer.push({ id, type: "thinking", content: "", lifecycle })

  const change = (status: "running" | "completed", content?: string, at?: number): boolean => {
    if (at !== undefined && (!Number.isFinite(at) || at < startedAtMs))
      throw new RangeError("Thinking completion must not precede its start")
    const row = buffer.snapshot().find(item => item.id === id)
    if (row?.type !== "thinking" || row.lifecycle?.status !== "running"
      || row.lifecycle.token !== token) return false

    const nextLifecycle: ToolLifecycle = status === "running" ? row.lifecycle
      : { ...row.lifecycle, status: "completed", finishedAtMs: at ?? Math.max(Date.now(), startedAtMs) }
    const updated: ChatRenderItem = { ...row, content: content ?? row.content, lifecycle: nextLifecycle }
    return buffer.update(id, updated)
  }

  return {
    id,
    update: content => change("running", content),
    finish: (content, at) => change("completed", content, at),
  }
}
