/** One correlated UI tool-row handle; the SDK facade retains the legacy
 * implementation source identity expected by existing direct consumers. */
import type { RenderToolName, RenderToolPayloadMap } from "../tool_renderer.types.js"
import type { ChatRenderItem, MutableChatRenderBuffer, ToolLifecycle } from "./types.contract.js";
import type { ToolHandle } from "./tool_handle.contract.js";


type ToolItem = Extract<ChatRenderItem, { type: "tool" }>
type ToolStart<K extends RenderToolName> = ToolItem & {
  id: string
  name: K
  payload: RenderToolPayloadMap[K]
}

export type { ToolHandle } from "./tool_handle.contract.js";

let nextToken = 0

/** Start one UI tool row and retain its identity across progress and result updates. */
export function createToolHandle<K extends RenderToolName>(
  buffer: MutableChatRenderBuffer,
  item: ToolStart<K>,
  startedAtMs = Date.now(),
): ToolHandle<K> {
  if (!item.id.trim()) throw new Error("Tool handle requires a non-empty row ID")
  if (!Number.isFinite(startedAtMs) || startedAtMs < 0) throw new RangeError("Invalid tool start time")
  if (buffer.snapshot().some((row) => row.id === item.id)) throw new Error("Tool row ID already exists")

  const token = ++nextToken
  const lifecycle: ToolLifecycle = { status: "running", startedAtMs, token }
  // The correlated tool name and payload arrive together as a single typed item.
  const payload = { ...item.payload }
  if (item.name === "summary" || "status" in payload) Object.assign(payload, { status: "running" })
  buffer.push(Object.assign({}, item, { lifecycle, payload }))

  const change = (status: ToolLifecycle["status"], patch?: Partial<RenderToolPayloadMap[K]>, at?: number): boolean => {
    if (at !== undefined && (!Number.isFinite(at) || at < startedAtMs))
      throw new RangeError("Tool completion must not precede its start")
    const row = buffer.snapshot().find((entry) => entry.id === item.id)
    if (row?.type !== "tool" || row.name !== item.name
      || row.lifecycle?.status !== "running" || row.lifecycle.token !== token) return false
    const nextLifecycle: ToolLifecycle = status === "running" ? row.lifecycle
      : { ...row.lifecycle, status, finishedAtMs: at ?? Math.max(Date.now(), startedAtMs) }
    const nextPayload = { ...row.payload, ...patch }
    // A few existing renderers also consume their own presentation status.
    // Keep it synchronized so a completed Read/Cancel cannot keep shimmering.
    if (item.name === "summary" || "status" in nextPayload) {
      Object.assign(nextPayload, { status })
    }
    const updated: ToolItem = { ...row }
    Object.assign(updated, { payload: nextPayload, lifecycle: nextLifecycle })
    return buffer.update(item.id, updated)
  }

  return {
    id: item.id,
    update: (patch) => change("running", patch),
    finish: (patch, at) => change("completed", patch, at),
  }
}
