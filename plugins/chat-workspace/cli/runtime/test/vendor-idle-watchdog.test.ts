import { expect, test } from "bun:test"
import type { HHError } from "@hh/error-contract"
import type { SessionEvent } from "../src/package/session-runner-local.contract.js"
import { createVendorIdleWatchdog, vendorIdleTimeoutMs, type ScheduleVendorDeadline } from "../src/package/host_chat.public.js"

class Clock {
  now = 0
  nextId = 0
  tasks = new Map<number, { at: number; callback(): void }>()
  callbacks: Array<() => void> = []
  readonly schedule: ScheduleVendorDeadline = (delay, callback) => {
    const id = ++this.nextId
    this.tasks.set(id, { at: this.now + delay, callback })
    this.callbacks.push(callback)
    return () => { this.tasks.delete(id) }
  }
  advance(milliseconds: number): void {
    const target = this.now + milliseconds
    for (;;) {
      const next = [...this.tasks].sort((left, right) => left[1].at - right[1].at)[0]
      if (next === undefined || next[1].at > target) break
      this.now = next[1].at
      this.tasks.delete(next[0])
      next[1].callback()
    }
    this.now = target
  }
}

function event(source: string, type: string, data: unknown = {}): SessionEvent {
  return { sequence: 1n, timestamp_ms: 123n, source, type, data, level: 2, references: [] }
}

function fixture(clock = new Clock()) {
  const errors: HHError[] = []
  const watchdog = createVendorIdleWatchdog((error) => { errors.push(error) }, clock.schedule)
  return { clock, errors, watchdog }
}

test("Host times out at five minutes even before the first vendor event", () => {
  const { clock, errors } = fixture()
  expect(vendorIdleTimeoutMs).toBe(300000)
  clock.advance(299999)
  expect(errors).toEqual([])
  clock.advance(1)
  expect(errors).toHaveLength(1)
  expect(errors[0]).toEqual({
    source: "host_cli", operation: "wait_vendor_event", type: "timeout",
    message: "Vendor emitted no event for 5 minutes",
    data: [{ timeout_ms: 300000, vendor_event_count: 0, last_vendor_event: null }], causes: [],
  })
  clock.advance(300000)
  expect(errors).toHaveLength(1)
})

test("Session, Terminal and provider lifecycle/snapshot events cannot postpone the vendor deadline", () => {
  const { clock, errors, watchdog } = fixture()
  const internal = [
    event("session_runtime", "command_finished"),
    event("sessions_v2", "context_usage"),
    event("sessions_v2", "terminal_output_delta"),
    event("provider", "reasoning_snapshot"),
    event("provider", "started", { phase: "summary" }),
    event("provider", "finished", { phase: "request" }),
    event("sessions_v2", "data", { raw: "synthetic" }),
    event("provider", "data", { response: "reasoning" }),
  ]
  for (let second = 0; second < 300; second++) {
    for (const item of internal) watchdog.observe(item)
    clock.advance(1000)
  }
  expect(errors).toHaveLength(1)
  expect(errors[0]?.data).toEqual([{ timeout_ms: 300000, vendor_event_count: 0, last_vendor_event: null }])
})

test("each raw vendor event resets the full five minutes, including reasoning, summary and DONE", () => {
  const { clock, errors, watchdog } = fixture()
  for (const [phase, raw] of [["request", "reasoning"], ["summary", "summary"], ["request", "[DONE]"]]) {
    clock.advance(299999)
    expect(errors).toEqual([])
    watchdog.observe(event("provider", "data", { phase, raw }))
    expect(errors).toEqual([])
  }
  clock.advance(299999)
  expect(errors).toEqual([])
  clock.advance(1)
  expect(errors).toHaveLength(1)
  expect(errors[0]?.data).toEqual([{
    timeout_ms: 300000, vendor_event_count: 3,
    last_vendor_event: { sequence: "1", timestamp_ms: "123" },
  }])
})

test("closing a Send clears its timer and ignores an already queued deadline callback", () => {
  const { clock, errors, watchdog } = fixture()
  const stale = clock.callbacks[0]
  watchdog.close()
  watchdog.close()
  clock.advance(600000)
  stale?.()
  watchdog.observe(event("provider", "data", { raw: "late" }))
  expect(clock.tasks.size).toBe(0)
  expect(errors).toEqual([])
})

test("an already queued old callback cannot expire a reset vendor deadline", () => {
  const { clock, errors, watchdog } = fixture()
  const stale = clock.callbacks[0]
  clock.advance(299999)
  watchdog.observe(event("provider", "data", { raw: "new event" }))
  stale?.()
  expect(errors).toEqual([])
  clock.advance(300000)
  expect(errors).toHaveLength(1)
})

test("vendor activity in one Send cannot keep another Send alive", () => {
  const clock = new Clock()
  const first = fixture(clock)
  const second = fixture(clock)
  clock.advance(299999)
  first.watchdog.observe(event("provider", "data", { raw: "first only" }))
  clock.advance(1)
  expect(first.errors).toEqual([])
  expect(second.errors).toHaveLength(1)
  first.watchdog.close()
})
