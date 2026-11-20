/** Demo-only copy. The application's production status/event model is unchanged. */
export type DemoLocale = "vi" | "en"
export type SessionClock = {
  firstAiRowAtMs: number
  /** Simulated native session_finished.timestamp_ms, not a React paint time. */
  sessionEndedAtMs?: number
}

const messages = {
  vi: {
    running: "Đang làm việc trong khoảng {duration}",
    finished: "Đã làm việc trong {duration}",
  },
  en: {
    running: "Working for about {duration}",
    finished: "Worked for {duration}",
  },
} as const

export function durationSeconds(start: number, end: number): number {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start)
    throw Error("Demo duration requires ordered event timestamps")
  return Math.floor((end - start) / 1000)
}

/** Show only units needed for the highest non-zero unit, but always retain
 * seconds: Ns → Np Ns → Nh Np Ns → Nd Nh Np Ns. */
export function formatDuration(totalSeconds: number): string {
  if (!Number.isSafeInteger(totalSeconds) || totalSeconds < 0)
    throw Error("Duration requires a non-negative integer number of seconds")
  const days = Math.floor(totalSeconds / 86400)
  const hours = Math.floor((totalSeconds % 86400) / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  if (days > 0) return `${days}d ${hours}h ${minutes}p ${seconds}s`
  if (hours > 0) return `${hours}h ${minutes}p ${seconds}s`
  if (minutes > 0) return `${minutes}p ${seconds}s`
  return `${seconds}s`
}

/** Only the simulated native EOF switches the UI from approximate to exact. */
export function workDurationLabel(clock: SessionClock, locale: DemoLocale, nowMs: number): string {
  const ended = clock.sessionEndedAtMs !== undefined
  // A new AI row may arrive after this component's last clock tick. The UI
  // must show 0s until its next tick, never reject a valid source timestamp.
  const endAtMs = ended ? clock.sessionEndedAtMs! : Math.max(clock.firstAiRowAtMs, nowMs)
  const seconds = durationSeconds(clock.firstAiRowAtMs, endAtMs)
  return messages[locale][ended ? "finished" : "running"]
    .replace("{duration}", formatDuration(seconds))
}
