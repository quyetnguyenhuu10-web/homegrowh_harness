import { expect, test } from "bun:test"
import { isMainThread } from "node:worker_threads"
import { resolve } from "node:path"

// No native runtime, network or repository lease is needed for these boundary
// tests. A nonexistent executable directory proves startup stays deferred.
test("Session Worker operations can be imported on the main thread without installing IPC", async () => {
  expect(isMainThread).toBe(true)
  const before = globalThis.onmessage
  const operations = await import("../src/package/host_chat.public.js")
  expect(typeof operations.runSessionModelLocal).toBe("function")
  expect(typeof operations.createVendorIdleWatchdog).toBe("function")
  expect(globalThis.onmessage).toBe(before)
})

test("real Session Worker retains ready, correlated cancellation and malformed-run errors without native startup", async () => {
  const { spawnSessionWorker } = await import("../src/package/host_chat.public.js")
  const worker = spawnSessionWorker({
      ...process.env,
      HH_EXECUTABLE_DIR: resolve(import.meta.dirname, "__missing_native_executables__"),
      HH_RUNNER_HUB_ENDPOINT: "", HH_RUNNER_HUB_EXECUTABLE: "",
      HH_RUNNER_REQUESTS_ADDRESS: "", HH_RUNNER_RESPONSES_ADDRESS: "",
  })
  const queued: unknown[] = []
  let receive: ((value: unknown) => void) | null = null
  let fail: ((reason: Error) => void) | null = null
  worker.onmessage = event => {
    if (receive) { const accept = receive; receive = null; fail = null; accept(event.data) }
    else queued.push(event.data)
  }
  worker.onerror = event => { fail?.(new Error(event.message)) }
  const next = async (): Promise<unknown> => {
    if (queued.length) return queued.shift()
    return new Promise((accept, reject) => {
      const timer = setTimeout(() => reject(new Error("Session Worker boundary response timed out")), 4000)
      receive = value => { clearTimeout(timer); accept(value) }
      fail = reason => { clearTimeout(timer); reject(reason) }
    })
  }
  try {
    expect(await next()).toEqual({ type: "ready", ok: true })
    worker.postMessage({ type: "cancel", id: 41, requestId: 73 })
    const cancelled = await next() as { type: string; requestId: number; ok: boolean; error: Record<string, unknown> }
    expect(cancelled.type).toBe("cancel_result")
    expect(cancelled.requestId).toBe(73)
    expect(cancelled.ok).toBe(false)
    expect(cancelled.error.type).toBe("state_error")
    expect(Object.keys(cancelled.error).sort()).toEqual(["causes", "data", "message", "operation", "source", "type"])
    worker.postMessage({ type: "run", id: 99, config: {} })
    const handoff = await next() as { type: string; id: number; event: { type: string } }
    const rejected = await next() as { type: string; id: number; error: { type: string } }
    expect(handoff.type).toBe("event")
    expect(handoff.id).toBe(99)
    expect(handoff.event.type).toBe("session_handoff_failed")
    expect(rejected.type).toBe("error")
    expect(rejected.id).toBe(99)
    // Direct mode retains its original typed-parent behavior: a malformed
    // configuration becomes a captured exception (Hub mode validates earlier).
    expect(rejected.error.type).toBe("exception")
  } finally {
    await worker.terminate()
  }
})
