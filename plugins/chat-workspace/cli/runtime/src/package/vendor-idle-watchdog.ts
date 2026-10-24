import { normalize_error, type HHError } from "../../../../../../package/error_contract/error.mjs"
import type { SessionEvent } from "./session-runner-local.js"

export const vendorIdleTimeoutMs = 5 * 60 * 1000
export type ScheduleVendorDeadline = (delayMs: number, callback: () => void) => () => void
export type VendorIdleWatchdog = { observe(event: SessionEvent): void; close(): void }

const scheduleDeadline: ScheduleVendorDeadline = (delayMs, callback) => {
  try {
    const timer = setTimeout(callback, delayMs)
    return () => { clearTimeout(timer) }
  } catch (error) {
    throw normalize_error(error, { source: "host_cli", operation: "schedule_vendor_deadline", data: [{ delay_ms: delayMs }] })
  }
}

/** Host policy: local Session/provider bookkeeping is not vendor traffic. */
export function createVendorIdleWatchdog(
  onTimeout: (error: HHError) => void,
  schedule: ScheduleVendorDeadline = scheduleDeadline,
): VendorIdleWatchdog {
  let closed = false
  let generation = 0
  let vendorEvents = 0
  let lastVendorEvent: { sequence: string; timestamp_ms: string } | null = null
  let cancelDeadline = () => {}

  const arm = () => {
    const current = ++generation
    cancelDeadline()
    cancelDeadline = schedule(vendorIdleTimeoutMs, () => {
      if (closed || current !== generation) return
      closed = true
      generation++
      onTimeout({
        source: "host_cli", operation: "wait_vendor_event", type: "timeout",
        message: "Vendor emitted no event for 5 minutes",
        data: [{ timeout_ms: vendorIdleTimeoutMs, vendor_event_count: vendorEvents, last_vendor_event: lastVendorEvent }],
        causes: [],
      })
    })
  }
  arm()
  return {
    observe(event) {
      if (closed || event.source !== "provider" || event.type !== "data") return
      const data = event.data
      if (typeof data !== "object" || data === null || Array.isArray(data)
        || !("raw" in data) || typeof data.raw !== "string") return
      vendorEvents++
      lastVendorEvent = { sequence: String(event.sequence), timestamp_ms: String(event.timestamp_ms) }
      arm()
    },
    close() {
      if (closed) return
      closed = true
      generation++
      cancelDeadline()
    },
  }
}
