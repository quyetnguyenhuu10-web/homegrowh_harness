import { expect, test } from "bun:test"
import type { HHError } from "@hh/plugin-loader"
import { hostError } from "../src/support.js"
import type { SessionConfig, SessionConnectionApi, RequestStatus } from "../src/domain/session.js"
import { RuntimeActivity } from "../src/orchestration/activity.js"
import { driveSession, runSessionTurn } from "../src/orchestration/turn.js"
import { deferred, event, idle } from "./helpers.js"

const config: SessionConfig = { settings_path: "fixture", credential_signature: "fixture", model_id: "fixture" }

function driverFixture() {
  const activity = new RuntimeActivity()
  const calls: Array<{ name: string; args: unknown[] }> = []
  let turn = 0
  const status: RequestStatus = { turn_id: 1n, model_finished: false, tools_seen: 2n, tools_completed: 0n,
    next_tool: { tool_index: 0n, ready: false, tool_call: {} }, context_usage: 120n, context_limit: 64000n, checkpoint_exact: false }
  const inspected = deferred<void>()
  let onStatus: (() => void) | undefined
  const connection: SessionConnectionApi = {
    id: 1n, readEvent: async () => null, parseEvent: async () => event("fixture"), close: async () => {},
    async command(name, ...args) {
      calls.push({ name, args })
      let state: "request" | "streaming" | "finished" | "closed" = "streaming"
      let result: unknown = null
      if (name === "register_session") state = "request"
      if (name === "start_request" && ++turn > 1) {
        status.turn_id = BigInt(turn); status.model_finished = true; status.tools_seen = 0n; status.tools_completed = 0n; status.next_tool = null
      }
      if (name === "declare_request") result = { context_usage: 100n, context_limit: 64000n, compact: false, model: "fixture", provider: "fixture" }
      if (name === "request_status") { result = structuredClone(status); onStatus?.(); inspected.resolve() }
      if (name === "approve_tool") {
        expect(args).toEqual([status.turn_id, status.next_tool!.tool_index])
        status.tools_completed = BigInt(status.tools_completed) + 1n
        status.context_usage = BigInt(status.context_usage) + 10n
        status.next_tool = status.tools_completed < status.tools_seen
          ? { tool_index: status.tools_completed, ready: true, tool_call: {} } : null
        result = structuredClone(status)
      }
      if (name === "complete_request") state = turn > 1 ? "finished" : "request"
      if (name === "close") state = "closed"
      return { command_id: BigInt(calls.length), state, result }
    },
  }
  return { connection, activity, calls, status, inspected, onStatus: (callback: () => void) => { onStatus = callback } }
}

test("the caller sleeps until an event and issues one approval per authoritative head", async () => {
  const f = driverFixture()
  const running = driveSession(f.connection, config, f.activity, new AbortController().signal)
  await f.inspected.promise
  await idle()
  expect(f.calls.filter((call) => call.name === "request_status")).toHaveLength(1)
  f.activity.event({ ...event("command_finished"), source: "session_runtime" })
  await idle()
  expect(f.calls.filter((call) => call.name === "request_status")).toHaveLength(1)
  f.status.next_tool!.ready = true
  f.status.model_finished = true
  f.activity.event(event("tool_ready"))
  await running
  expect(f.calls.filter((call) => call.name === "approve_tool").map((call) => call.args)).toEqual([[1n, 0n], [1n, 1n]])
})

test("readiness arriving during request_status cannot be lost", async () => {
  const f = driverFixture()
  f.onStatus(() => {
    if (f.status.next_tool?.ready === false) {
      f.status.next_tool.ready = true; f.status.model_finished = true
      f.activity.event(event("tool_ready"))
    }
  })
  await driveSession(f.connection, config, f.activity, new AbortController().signal)
  expect(f.calls.filter((call) => call.name === "approve_tool")).toHaveLength(2)
})

test("context usage follows native declare and request status checkpoints", async () => {
  const activity = new RuntimeActivity()
  const seen: Array<{ used: number | bigint; limit: number | bigint; checkpointExact?: boolean }> = []
  const connection: SessionConnectionApi = {
    id: 1n,
    readEvent: async () => null,
    parseEvent: async () => event("fixture"),
    close: async () => {},
    async command(name) {
      if (name === "declare_request") return { command_id: 2n, state: "request", result: {
        context_usage: 111n, context_limit: 64000n, compact: false, model: "fixture", provider: "fixture",
      } }
      if (name === "request_status") return { command_id: 4n, state: "streaming", result: {
        turn_id: 1n, model_finished: true, tools_seen: 0n, tools_completed: 0n, next_tool: null,
        context_usage: 222n, context_limit: 64000n, checkpoint_exact: true,
      } }
      if (name === "complete_request") return { command_id: 5n, state: "finished", result: {} }
      return { command_id: 1n, state: "request", result: {} }
    },
  }
  await driveSession(connection, config, activity, new AbortController().signal, true, undefined, value => seen.push(value))
  expect(seen).toEqual([
    { used: 111n, limit: 64000n },
    { used: 222n, limit: 64000n, checkpointExact: true },
  ])
})

test("request_failed forwards the original six fields and cause tree", async () => {
  const f = driverFixture()
  const original = hostError("provider", "request", "http_error", "HTTP response", [{ status: 429 }],
    [hostError("transport", "read", "system_error", "native read", [{ code: "EPIPE" }])])
  const running = driveSession(f.connection, config, f.activity, new AbortController().signal)
  await f.inspected.promise
  f.activity.event(event("request_failed", { error: original }))
  await expect(running).rejects.toBe(original)
})

test("EOF wakes an idle caller", async () => {
  const f = driverFixture()
  const running = driveSession(f.connection, config, f.activity, new AbortController().signal)
  await f.inspected.promise
  f.activity.end()
  await expect(running).rejects.toMatchObject({ type: "protocol_error", operation: "wait_request" })
})

test("cancel during a blocked registration closes transport once and joins persistence", async () => {
  const controller = new AbortController()
  const registering = deferred<void>()
  const blocked = deferred<never>()
  const stream = deferred<null>()
  let closed = 0
  let finished = 0
  const connection: SessionConnectionApi = {
    id: 1n, parseEvent: async () => event("fixture"), readEvent: () => stream.promise,
    command: async () => { registering.resolve(); return blocked.promise },
    close: async () => { ++closed; stream.resolve(null); blocked.reject(hostError("session_api", "execute_command", "state_error", "Closing")) },
  }
  const running = runSessionTurn({ session: { open: async () => connection }, config, signal: controller.signal,
    onEvent: () => {}, finish: async () => { ++finished }, event: () => {}, error: () => {} })
  await registering.promise
  controller.abort()
  await running
  expect(closed).toBe(1)
  expect(finished).toBe(1)
})

test("cancel during open still releases the late runtime capability", async () => {
  const controller = new AbortController()
  const opening = deferred<SessionConnectionApi>()
  const entered = deferred<void>()
  let closed = 0
  let finished = 0
  const running = runSessionTurn({ session: { open: () => { entered.resolve(); return opening.promise } }, config,
    signal: controller.signal, onEvent: () => {}, finish: async () => { ++finished }, event: () => {}, error: () => {} })
  await entered.promise
  controller.abort()
  opening.resolve({ ...driverFixture().connection, close: async () => { ++closed } })
  await running
  expect(closed).toBe(1)
  expect(finished).toBe(1)
})

test("startup and persistence cleanup failures are both preserved", async () => {
  const primary = hostError("fixture", "open", "system_error", "native open", [{ code: "ENOENT" }])
  const cleanup = hostError("fixture", "flush", "system_error", "native flush", [{ errno: 5 }])
  try {
    await runSessionTurn({ session: { open: async () => { throw primary } }, config, signal: new AbortController().signal,
      onEvent: () => {}, finish: async () => { throw cleanup }, event: () => {}, error: () => {} })
    throw new Error("Expected runSessionTurn to fail")
  } catch (error) {
    expect((error as HHError).causes).toEqual([primary, cleanup])
  }
})

test("early cancellation does not swallow a persistence cleanup failure", async () => {
  const controller = new AbortController()
  const cleanup = hostError("fixture", "close", "system_error", "native close", [{ errno: 5 }])
  controller.abort()
  await expect(runSessionTurn({ session: { open: async () => driverFixture().connection }, config, signal: controller.signal,
    onEvent: () => {}, finish: async () => { throw cleanup }, event: () => {}, error: () => {} })).rejects.toBe(cleanup)
})

test("control-path failure that prevents provider progress cancels the native request", async () => {
  const original = hostError("session_api", "declare_request", "state_error", "Cannot declare request")
  const stream = deferred<null>()
  let nativeClosed = 0
  let transportClosed = 0
  const connection: SessionConnectionApi = {
    id: 1n,
    readEvent: () => stream.promise,
    parseEvent: async () => event("fixture"),
    async command(name) {
      if (name === "declare_request") throw original
      return { command_id: 1n, state: "request", result: {} }
    },
    async closeSession() { ++nativeClosed },
    async close() { ++transportClosed; stream.resolve(null) },
  }
  await expect(runSessionTurn({ session: { open: async () => connection }, config, signal: new AbortController().signal,
    onEvent: () => {}, finish: async () => {}, event: () => {}, error: () => {} })).rejects.toBe(original)
  expect(nativeClosed).toBe(1)
  expect(transportClosed).toBe(1)
})
