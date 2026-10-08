import type { RuntimeEvent } from "../src/runtime.js"
import type { ChatWorkspace } from "../src/stream/workspace.js"
import { classifyEvent } from "../src/event-classifier.js"

export function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

export const event = (type: string, data: unknown = {}): RuntimeEvent => ({
  kind: "event", sequence: 1n, timestamp_ms: 1000n, source: "sessions", level: 2, type, references: [], data,
})

export const idle = () => new Promise<void>((resolve) => setImmediate(resolve))

export const dispatchWorkspaceEvent = (workspace: ChatWorkspace, event: RuntimeEvent) => classifyEvent(event, {
  host: workspace.hostHandlers(),
  session: {
    send() {},
    cancel() {},
    event() {},
  },
})
