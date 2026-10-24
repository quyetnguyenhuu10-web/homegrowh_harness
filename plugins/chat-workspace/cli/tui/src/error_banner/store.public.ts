/** Notice state belongs to its banner instance and lives until dispose(). */
export type BannerStatus = "warning" | "waring" | "success" | "error"

export type BannerNotice = {
  id: number
  summary: string
  raw: string
  status: BannerStatus
}

export type ErrorBannerApi = {
  show(summary: string, raw: string, status: BannerStatus): void
  current(): BannerNotice | null
  subscribe(listener: (notice: BannerNotice | null) => void): () => void
  dismiss(): void
  dispose(): void
}

const BANNER_DURATION_MS = 10_000

type BannerTimer = {
  set(callback: () => void, ms: number): ReturnType<typeof setTimeout>
  clear(timer: ReturnType<typeof setTimeout>): void
}

const realTimer: BannerTimer = {
  set: (callback, ms) => setTimeout(callback, ms),
  clear: (timer) => clearTimeout(timer),
}

/** One active notice; each new call to show replaces it and restarts the 10s clock. */
export function createErrorBanner(timer: BannerTimer = realTimer): ErrorBannerApi {
  let current: BannerNotice | null = null
  let timeout: ReturnType<typeof setTimeout> | null = null
  let nextId = 1
  const listeners = new Set<(notice: BannerNotice | null) => void>()

  const emit = () => {
    for (const listener of listeners) listener(current)
  }
  const cancelTimeout = () => {
    if (timeout === null) return
    timer.clear(timeout)
    timeout = null
  }
  const dismiss = () => {
    cancelTimeout()
    if (current === null) return
    current = null
    emit()
  }

  return {
    show(summary, raw, status) {
      cancelTimeout()
      current = { id: nextId++, summary, raw, status }
      emit()
      timeout = timer.set(dismiss, BANNER_DURATION_MS)
      timeout.unref?.()
    },
    current: () => current,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    dismiss,
    dispose() {
      dismiss()
      listeners.clear()
    },
  }
}
