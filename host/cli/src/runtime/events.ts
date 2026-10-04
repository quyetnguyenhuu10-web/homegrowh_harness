import { objectValue } from "./value.js"
import type { RuntimeEvent } from "./types.js"

export class RuntimeActivity {
  #version = 0
  #failure: unknown = null
  #waiters = new Set<{ resolve: () => void; reject: (error: unknown) => void }>()

  get version() { return this.#version }

  event(event: RuntimeEvent) {
    if (event.source === "sessions" && ["tool_ready", "request_finished", "request_failed"].includes(event.type)) {
      this.notify()
    }
  }

  notify() {
    this.#version += 1
    for (const waiter of this.#waiters) waiter.resolve()
    this.#waiters.clear()
  }

  fail(error: unknown) {
    if (this.#failure === null) this.#failure = error
    for (const waiter of this.#waiters) waiter.reject(this.#failure)
    this.#waiters.clear()
  }

  wait(version: number) {
    if (this.#failure !== null) return Promise.reject(this.#failure)
    if (version !== this.#version) return Promise.resolve()
    return new Promise<void>((resolve, reject) => this.#waiters.add({ resolve, reject }))
  }
}

export function databaseEvent(event: RuntimeEvent): RuntimeEvent {
  const supportedKind = new Set([
    "event", "ready", "protocol_error", "runtime_failed", "command_finished", "command_failed",
    "provider_http_error", "provider_failed", "session_failed", "session_secondary_error",
  ])
  return {
    kind: supportedKind.has(event.kind) ? event.kind : "event",
    sequence: event.sequence,
    timestamp_ms: event.timestamp_ms,
    source: event.source,
    level: event.level,
    type: event.type,
    references: event.references,
    data: event.data,
    ...(event.command_id === undefined ? {} : { command_id: event.command_id }),
    ...(event.state === undefined ? {} : { state: event.state }),
    ...(event.result === undefined ? {} : { result: event.result }),
    ...(event.protocol_version === undefined ? {} : { protocol_version: event.protocol_version }),
    ...(event.exit_code === undefined ? {} : { exit_code: event.exit_code }),
  }
}
