import type { MutableChatRenderBuffer } from "./types.contract.js";
import type { CompactionHandle } from "./compaction_handle.contract.js";


/** A logical row handle: never holds a React component or DOM reference. */
export type { CompactionHandle } from "./compaction_handle.contract.js";

/** Start (or attach to) one compaction row, then update that same row by ID. */
export function createCompactionHandle(
  buffer: MutableChatRenderBuffer,
  id: string,
  startedAtMs = Date.now(),
): CompactionHandle {
  if (!id.trim()) throw new Error("Compaction row ID must not be empty")
  const existing = buffer.snapshot().find((item) => item.id === id)
  if (existing !== undefined) {
    if (existing.type !== "tool" || existing.name !== "summary"
      || (existing.payload.status !== "running" && existing.payload.status !== "runing")) {
      throw new Error("Compaction row ID is already owned by another or completed row")
    }
  } else {
    buffer.push({ id, type: "tool", name: "summary",
      payload: { status: "running", startedAtMs, seconds: 0 } })
  }

  const change = (status: "running" | "completed", seconds?: number): boolean => {
    if (seconds !== undefined && (!Number.isFinite(seconds) || seconds < 0)) {
      throw new RangeError("Compaction seconds must be finite and nonnegative")
    }
    const row = buffer.snapshot().find((item) => item.id === id)
    if (row?.type !== "tool" || row.name !== "summary"
      || (row.payload.status !== "running" && row.payload.status !== "runing")) return false

    const duration = seconds ?? row.payload.seconds
    return buffer.update(id, {
      id, type: "tool", name: "summary",
      payload: status === "running"
        ? { ...row.payload, status: "running", seconds: duration ?? 0 }
        : { status, ...(duration === undefined ? {} : { seconds: duration }) },
    })
  }

  return {
    id,
    update: ({ seconds }) => change("running", seconds),
    finish: (value) => change("completed", value?.seconds),
  }
}
