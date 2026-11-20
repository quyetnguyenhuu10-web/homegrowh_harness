import { expect, test } from "bun:test"
import { runOwnedSend } from "../../../backend/src/backend/send_lifecycle_owner.js"
import { normalize_error } from "@hh/error-contract"

function owner(options: {
  execute?: () => Promise<void>
  close?: () => Promise<void>
  handoff?: () => Promise<void>
  closing?: () => void
  runtime?: number
  cancelled?: boolean
} = {}) {
  let runtime = options.runtime
  const steps: string[] = []
  const errors: unknown[] = []
  const activity: string[] = []
  return {
    steps, errors, activity,
    get runtime() { return runtime },
    run: () => runOwnedSend({
      conversationId: "conv", sendId: "send",
      normalize: (cause, operation) => normalize_error(cause, { source: "chat_workspace", operation }),
      runtimeId: () => runtime,
      closing: () => { steps.push("closing"); options.closing?.() },
      execute: async () => { steps.push("execute"); await options.execute?.() },
      closeRuntime: async id => {
        steps.push("close_runtime:" + id)
        await options.close?.()
        runtime = undefined
      },
      handoff: async () => { steps.push("handoff"); await options.handoff?.() },
      report: error => { steps.push("banner"); errors.push(error) },
      activity: status => { steps.push("activity:" + status); activity.push(status) },
      unresolved: () => { steps.push("unresolved") },
      finalize: () => { steps.push("finalize") },
      cancelledBeforeNative: () => options.cancelled === true,
    }),
  }
}

test("successful Send hands off after Session V2 released its runtime", async () => {
  const testOwner = owner()
  await testOwner.run()
  expect(testOwner.steps).toEqual(["execute", "handoff", "activity:completed", "finalize"])
  expect(testOwner.errors).toHaveLength(0)
})

test("any escaping native Send error triggers explicit close and only then handoff/error banner", async () => {
  const issue = { source: "chat_workspace", operation: "file_changes", type: "schema_error",
    message: "Projection failed", data: [], causes: [] }
  const testOwner = owner({ runtime: 123, execute: async () => { throw issue } })
  await testOwner.run()
  expect(testOwner.steps).toEqual([
    "execute", "closing", "close_runtime:123", "handoff", "banner", "activity:failed", "finalize",
  ])
  expect(testOwner.errors).toEqual([issue])
  expect(testOwner.runtime).toBeUndefined()
})

test("failed close preserves owner lock and reports both original and cleanup errors", async () => {
  const testOwner = owner({ runtime: 24, execute: async () => { throw Error("tool parser failed") },
    close: async () => { throw Error("native close refused") } })
  await testOwner.run()
  expect(testOwner.steps).toEqual([
    "execute", "closing", "close_runtime:24", "banner", "unresolved", "finalize",
  ])
  expect(testOwner.runtime).toBe(24)
  expect(testOwner.errors).toHaveLength(1)
  expect(testOwner.errors[0]).toMatchObject({ source: "chat_workspace",
    operation: "send_lifecycle", type: "dependency_error" })
  expect(JSON.stringify(testOwner.errors)).toContain("tool parser failed")
  expect(JSON.stringify(testOwner.errors)).toContain("native close refused")
})

test("a failing UI status update cannot interrupt the owner's native close", async () => {
  const testOwner = owner({ runtime: 92,
    closing: () => { throw Error("UI status transport failed") },
    execute: async () => { throw Error("Session failed") } })
  await testOwner.run()
  expect(testOwner.steps).toEqual([
    "execute", "closing", "close_runtime:92", "handoff", "banner", "activity:failed", "finalize",
  ])
  expect(JSON.stringify(testOwner.errors)).toContain("UI status transport failed")
})

test("a runtime leaked after apparent success is closed and cannot report completed", async () => {
  const testOwner = owner({ runtime: 73 })
  await testOwner.run()
  expect(testOwner.steps).toEqual([
    "execute", "closing", "close_runtime:73", "handoff", "banner", "activity:failed", "finalize",
  ])
  expect(testOwner.errors).toHaveLength(1)
})

test("handoff failure never reports completed or allows false release", async () => {
  const testOwner = owner({ handoff: async () => { throw Error("RAM worker crashed") } })
  await testOwner.run()
  expect(testOwner.steps).toEqual(["execute", "handoff", "banner", "unresolved", "finalize"])
  expect(testOwner.errors).toHaveLength(1)
})

test("cancel before native registration releases the preflight RAM without fabricating native completion", async () => {
  const testOwner = owner({ cancelled: true, execute: async () => { throw Error("cancelled before native") } })
  await testOwner.run()
  expect(testOwner.steps).toEqual(["execute", "handoff", "activity:completed", "finalize"])
})
