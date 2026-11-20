import { expect, test } from "bun:test"
import type { PreparedSessionConfig } from "../src/lib/session-config-api.js"
import type { SessionEvent, SessionRunControl } from "../src/package/session-runner-local.contract.js"
import type { WorkerRequest, WorkerResponse } from "../src/package/host_chat.public.js"
import { SessionRunnerCorrelation } from "../src/package/worker-request-correlation.js"

test("correlation state drains each pending identity once and retains the worker failure", async () => {
  const correlation = new SessionRunnerCorrelation<{
    resolve(): void
    reject(error: unknown): void
    name: string
  }>()
  const waiting = correlation.ready.catch((error: unknown) => error)
  const failures: unknown[] = []
  const first = correlation.addRun({ name: "first", resolve() {}, reject: (error) => failures.push(error) })
  const second = correlation.addRun({ name: "second", resolve() {}, reject: (error) => failures.push(error) })
  const cancel = correlation.addCancellation({ resolve() {}, reject: (error) => failures.push(error) })
  expect([first, second, cancel]).toEqual([1, 2, 1])
  expect(correlation.takeRun(second)?.name).toBe("second")
  expect(correlation.takeRun(second)).toBeUndefined()
  expect(correlation.takeCancellation(cancel)).toBeDefined()
  expect(correlation.takeCancellation(cancel)).toBeUndefined()

  const failure = { source: "host_session_worker", operation: "worker_error", type: "dependency_error",
    message: "failed", data: [], causes: [{ source: "sessions_v2", operation: "read_event",
      type: "io_error", message: "pipe", data: [{ code: 5 }], causes: [] }] }
  const detached = correlation.failed(failure)
  expect(await waiting).toBe(failure)
  expect(detached.runs.map((run) => run.name)).toEqual(["first"])
  expect(detached.cancellations).toEqual([])
  expect(correlation.findRun(first)).toBeUndefined()
  expect(() => correlation.addRun({ name: "late", resolve() {}, reject() {} })).toThrow()
})

test("multi-client transport preserves event ordering, cancel IDs and original worker errors", async () => {
  class TestWorker {
    static instance: TestWorker | null = null
    readonly posted: WorkerRequest[] = []
    onmessage: ((message: MessageEvent<WorkerResponse>) => void) | null = null
    onerror: ((event: ErrorEvent) => void) | null = null
    failPosting = false
    readonly href: string

    constructor(url: string) { this.href = url; TestWorker.instance = this }
    unref() {}
    postMessage(request: WorkerRequest) {
      if (this.failPosting) throw new Error("postMessage failed")
      this.posted.push(request)
    }
    emit(response: WorkerResponse) {
      this.onmessage?.({ data: response } as MessageEvent<WorkerResponse>)
    }
    fail(error: unknown) {
      this.onerror?.({ error, message: "Worker failed" } as ErrorEvent)
    }
  }

  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "Worker")
  Object.defineProperty(globalThis, "Worker", { configurable: true, writable: true, value: TestWorker })
  try {
    // Import *after* installing the Worker double: the real module creates its
    // single resident worker at module initialization.
    const { createSessionRunnerTransport } = await import("../src/package/host_chat.public.js")
    // This transport is new even when an earlier test has already cached the
    // facade's default resident-worker module.
    const worker = new TestWorker("file:///test/session-runner-worker.public.ts")
    const { prepareSessionRunner, runSessionModel } = createSessionRunnerTransport(
      worker as unknown as Worker & { unref(): void },
    )
    expect(worker.href).toContain("session-runner-worker.public.ts")
    worker.emit({ type: "ready", ok: true })
    await prepareSessionRunner()

    const config = {} as PreparedSessionConfig
    const firstEvents: SessionEvent[] = []
    const secondEvents: SessionEvent[] = []
    let firstControl: SessionRunControl | undefined
    let secondControl: SessionRunControl | undefined
    const first = runSessionModel(config, { push(...events) { return firstEvents.push(...events) } },
      (control) => { firstControl = control })
    const second = runSessionModel(config, { push(...events) { return secondEvents.push(...events) } },
      (control) => { secondControl = control })
    await Promise.resolve()
    expect(worker.posted).toEqual([
      { type: "run", id: 1, config }, { type: "run", id: 2, config },
    ])

    worker.emit({ type: "control_ready", id: 2 })
    worker.emit({ type: "control_ready", id: 1 })
    expect(firstControl).toBeDefined()
    expect(secondControl).toBeDefined()
    const firstCancel = firstControl!.cancel()
    const secondCancel = secondControl!.cancel()
    expect(worker.posted.slice(2)).toEqual([
      { type: "cancel", id: 1, requestId: 1 },
      { type: "cancel", id: 2, requestId: 2 },
    ])
    worker.emit({ type: "cancel_result", requestId: 2, ok: true })
    worker.emit({ type: "cancel_result", requestId: 1, ok: true })
    await Promise.all([firstCancel, secondCancel])

    const event: SessionEvent = {
      sequence: 3n, timestamp_ms: 4n, source: "sessions_v2", level: 2,
      type: "tool_ready", references: [], data: { tool_index: 7 },
    }
    worker.emit({ type: "event", id: 2, event })
    worker.emit({ type: "done", id: 2 })
    worker.emit({ type: "done", id: 1 })
    await Promise.all([first, second])
    expect(firstEvents).toEqual([])
    expect(secondEvents).toEqual([event])
    worker.emit({ type: "event", id: 2, event })
    expect(secondEvents).toEqual([event])

    let thirdControl: SessionRunControl | undefined
    const third = runSessionModel(config, { push() { return 0 } },
      (control) => { thirdControl = control })
    await Promise.resolve()
    worker.emit({ type: "control_ready", id: 3 })
    const rejectedCancel = thirdControl!.cancel()
    expect(worker.posted.at(-1)).toEqual({ type: "cancel", id: 3, requestId: 3 })
    const cancellationError = { source: "sessions_v2", operation: "cancel_session",
      type: "dependency_error", message: "Native cancel rejected", data: [],
      causes: [{ source: "ipc", operation: "write", type: "io_error",
        message: "Broken pipe", data: [{ code: 109 }], causes: [] }] }
    worker.emit({ type: "cancel_result", requestId: 3, ok: false, error: cancellationError })
    await expect(rejectedCancel).rejects.toEqual(cancellationError)

    worker.failPosting = true
    await expect(runSessionModel(config, { push() { return 0 } })).rejects.toThrow("postMessage failed")
    worker.failPosting = false
    let fourthControl: SessionRunControl | undefined
    const fourth = runSessionModel(config, { push() { return 0 } },
      (control) => { fourthControl = control })
    await Promise.resolve()
    worker.emit({ type: "control_ready", id: 5 })
    const outstandingCancel = fourthControl!.cancel()
    const original = { source: "sessions_v2", operation: "stream_event", type: "io_error",
      message: "Native stream broke", data: [{ code: 109 }], causes: [{
        source: "ipc", operation: "read", type: "system_error",
        message: "Broken pipe", data: [{ code: 109 }], causes: [],
      }] }
    // Register all handlers before the one worker-failure event rejects each
    // pending operation in the same synchronous dispatch.
    const settled = Promise.allSettled([third, fourth, outstandingCancel])
    worker.fail(original)
    const failures = await settled
    for (const failure of failures) {
      expect(failure.status).toBe("rejected")
      if (failure.status === "rejected")
        expect(failure.reason).toMatchObject({ source: "sessions_v2", causes: original.causes })
    }
    worker.emit({ type: "cancel_result", requestId: 4, ok: true })
    await expect(runSessionModel(config, { push() { return 0 } })).rejects.toBeDefined()
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "Worker", descriptor)
    else Reflect.deleteProperty(globalThis, "Worker")
  }
})
