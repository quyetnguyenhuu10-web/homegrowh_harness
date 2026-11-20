import type { RetryRow } from './types.js'
import { invalid } from './error.js'
import type { RetryHandle } from "./retry.contract.js";


/** One independent UI-owned retry lifecycle, not a model tool or tool group. */
export type { RetryHandle } from "./retry.contract.js";

export function createRetryHandle(id: string,
  publish: (row: RetryRow, initial: boolean) => void): RetryHandle {
  if (!id.startsWith("retry:") || typeof publish !== "function")
    throw invalid('retry_handle', "Retry handle requires its stable row identity and publisher")
  let current: RetryRow | undefined
  return {
    id,
    current: () => current,
    apply(row) {
      if (row.id !== id || row.type !== "tool" || row.name !== "retry"
        || row.payload.status !== row.lifecycle?.status)
        throw invalid('retry_handle', "Retry handle received another row or mismatched lifecycle")
      if (current && (current.lifecycle?.status !== "running"
        || row.payload.attempt < current.payload.attempt)) return false
      const initial = current === undefined
      current = row
      publish(row, initial)
      return true
    },
    settle(status, finishedAtMs: number) {
      if (!current || current.lifecycle?.status !== "running"
        || !Number.isSafeInteger(finishedAtMs) || finishedAtMs < current.lifecycle.startedAtMs) return false
      return this.apply({ ...current,
        payload: { ...current.payload, status },
        lifecycle: { ...current.lifecycle, status, finishedAtMs },
      })
    },
  }
}
