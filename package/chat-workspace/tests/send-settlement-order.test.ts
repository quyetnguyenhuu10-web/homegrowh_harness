import { expect, test } from "bun:test"
import { createSendRequestOwner } from "../../../backend/src/backend/send_request_owner.js"
import { runOwnedSend } from "../../../backend/src/backend/send_lifecycle_owner.js"

const gate = () => { let release!: () => void; const promise = new Promise<void>(done => { release = done }); return { promise, release } }
const tick = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }
function fixture(checkpointFailure?: unknown) {
  const native = gate(), checkpoint = gate(), worker = gate()
  const steps: string[] = [], failures: unknown[] = [], tasks = new Set<Promise<void>>()
  const active = new Map<string, string>(), runtimes = new Map<string, number>(), controls = new Map()
  let ramActive = false
  const owner = createSendRequestOwner({ ownerFor: () => ({ id: "owner", directory: "fixture" }),
    sends: new Map(), active, runtimes, controls, tasks, undoTasks: new Map(), sendTasks: new Map(),
    sessionRows: { begin: async () => { ramActive = true },
      handoff: async () => { steps.push("worker_requested"); await worker.promise; ramActive = false; steps.push("worker_ack") },
      isActive: () => ramActive },
    flow: { cancelledInPreflight: Symbol(),
      async runSend(_owner: unknown, _input: unknown, control: { phase: string }) {
        control.phase = "native"; runtimes.set("owner", 1); steps.push("native_started")
        await native.promise; runtimes.delete("owner"); steps.push("native_release_ack")
      },
      async checkpointHandoff() {
        expect(runtimes.has("owner")).toBe(false); steps.push("checkpoint_requested")
        await checkpoint.promise
        if (checkpointFailure !== undefined) throw checkpointFailure
        steps.push("checkpoint_fsync_ack")
      },
      flushCompleted() {
        expect(active.has("owner")).toBe(false); expect(ramActive).toBe(false)
        expect(steps).toContain("activity:completed"); steps.push("sqlite_started")
      },
      retractUnaccepted: async () => {}, clearCancelRows() {},
    },
    onAdmitted() {}, onReleased() {}, isClosing: () => false, models: () => [], runOwnedSend, sessionPlugin: {}, emit() {},
    activity: (_owner: string, _send: string, status: string) => { steps.push("activity:" + status) },
    publishStatus() {}, rejectWorkspaceApprovals() {}, rejectExtensionApprovals() {},
    rejectTerminalApprovals() {},
    report: (cause: unknown) => { failures.push(cause); return cause },
  } as unknown as Parameters<typeof createSendRequestOwner>[0])
  return { owner, native, checkpoint, worker, steps, failures, tasks, active, ramActive: () => ramActive }
}
test("native release -> durable fsync -> worker ACK -> terminal activity -> SQLite staging, never the reverse", async () => {
  const f = fixture()
  await f.owner.send({ type: "send", id: "send", conversationId: "owner", text: "hello", items: {} })
  await tick(); expect(f.steps).toEqual(["activity:running", "native_started"])
  f.native.release(); await tick()
  expect(f.steps.at(-1)).toBe("checkpoint_requested"); expect(f.active.has("owner")).toBe(true)
  expect(f.steps).not.toContain("activity:completed"); expect(f.steps).not.toContain("sqlite_started")
  f.checkpoint.release(); await tick()
  expect(f.steps.at(-1)).toBe("worker_requested"); expect(f.ramActive()).toBe(true)
  expect(f.steps).not.toContain("activity:completed")
  const finished = Promise.all([...f.tasks]); f.worker.release(); await finished
  expect(f.steps.slice(-4)).toEqual(["worker_requested", "worker_ack", "activity:completed", "sqlite_started"])
  expect(f.failures).toEqual([])
})
test("checkpoint failure keeps RAM/native lifecycle ownership unresolved; no false idle or DB staging", async () => {
  const failure = { source: "fs", operation: "fsync", type: "system_error", message: "durability not proven", data: [{code:5}], causes: [] }
  const f = fixture(failure)
  await f.owner.send({type:"send", id:"send", conversationId:"owner", text:"hello", items:{}})
  f.native.release(); f.checkpoint.release(); await Promise.all([...f.tasks])
  expect(f.failures).toEqual([failure]); expect(f.ramActive()).toBe(true); expect(f.active.has("owner")).toBe(true)
  expect(f.steps).not.toContain("worker_requested"); expect(f.steps).not.toContain("activity:completed")
  expect(f.steps).not.toContain("activity:failed"); expect(f.steps).not.toContain("sqlite_started")
})
