import { is_hh_error, normalize_error } from "../../../../package/error_contract/error.mjs"
import type { HHError } from "../../../../package/error_contract/error.mjs"

export type PanelErrorNotice = { id: number; error: HHError }
// GitHub owns its bounded transient stack. Preserve the original HHError,
// including every cause; only the displayed summary may choose a leaf message.
let notices: readonly PanelErrorNotice[] = []
let nextId = 1
const timers = new Map<number, ReturnType<typeof setTimeout>>()
const listeners = new Set<() => void>()
const publish = () => { for (const listener of listeners) listener() }

export function panelError(): HHError | null { return notices.at(-1)?.error ?? null }
export function panelErrors(): readonly PanelErrorNotice[] { return notices }
export function watchPanelError(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function reportPanelError(reason: unknown, operation: string): HHError {
  const error = is_hh_error(reason) ? reason :
    normalize_error(reason, { source: "github_ui", operation })
  // Polling the same failed request must not flood or restart visible notices.
  const raw = JSON.stringify(error)
  if (notices.some(notice => JSON.stringify(notice.error) === raw)) return error
  const notice = { id: nextId++, error }
  notices = [...notices, notice]
  while (notices.length > 5) clearPanelError(notices[0]!.id)
  timers.set(notice.id, setTimeout(() => clearPanelError(notice.id), 10_000))
  publish()
  return error
}

/** Without an ID, also releases all timers at panel teardown/test cleanup. */
export function clearPanelError(id?: number): void {
  const removed = notices.filter(notice => id === undefined || notice.id === id)
  if (!removed.length) return
  for (const notice of removed) {
    clearTimeout(timers.get(notice.id))
    timers.delete(notice.id)
  }
  notices = id === undefined ? [] : notices.filter(notice => notice.id !== id)
  publish()
}
