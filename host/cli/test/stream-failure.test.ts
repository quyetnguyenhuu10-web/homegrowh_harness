import { expect, test } from "bun:test"
import type { HHError } from "@hh/plugin-loader"
import { hostError } from "../src/support.js"
import type { SessionConfig, SessionConnectionApi } from "../src/domain/session.js"
import { runSessionTurn } from "../src/orchestration/turn.js"
import { EventBus } from "../src/event-bus.js"
import { deferred, event } from "./helpers.js"

test("EOF during a blocked command releases transport and retains the stream failure", async () => {
  const registering = deferred<void>()
  const blocked = deferred<never>()
  const stream = deferred<null>()
  let closed = 0
  const connection: SessionConnectionApi = { id: 1n, readEvent: () => stream.promise, parseEvent: async () => event("fixture"),
    command: async () => { registering.resolve(); return blocked.promise },
    close: async () => { ++closed; blocked.reject(hostError("fixture", "command", "state_error", "Closed")) },
  }
  const config: SessionConfig = { model_id: "fixture", settings_path: "fixture", credential_signature: "fixture" }
  const running = runSessionTurn({ session: { open: async () => connection }, config, signal: new AbortController().signal,
    bus: new EventBus(), finish: async () => {}, error: () => {} })
  await registering.promise
  stream.resolve(null)
  try { await running; expect.unreachable() } catch (error) {
    const failure = error as HHError
    expect(failure.causes.some((cause) => cause.operation === "read_events" && cause.type === "protocol_error")).toBe(true)
  }
  expect(closed).toBe(1)
})

test("database cleanup failure is preserved without becoming a process-kill mechanism", async () => {
  const registering = deferred<void>()
  const blocked = deferred<never>()
  const stream = deferred<null>()
  const original = hostError("database", "append", "system_error", "native write", [{ errno: 5 }])
  const connection: SessionConnectionApi = { id: 1n, readEvent: () => stream.promise, parseEvent: async () => event("fixture"),
    command: async () => { registering.resolve(); return blocked.promise },
    close: async () => { stream.resolve(null); blocked.reject(original) },
  }
  const config: SessionConfig = { model_id: "fixture", settings_path: "fixture", credential_signature: "fixture" }
  const running = runSessionTurn({ session: { open: async () => connection }, config, signal: new AbortController().signal,
    bus: new EventBus(), finish: async () => { throw original }, error: () => {} })
  await registering.promise
  stream.resolve(null)
  try { await running; expect.unreachable() } catch (error) {
    const failure = error as HHError
    expect(failure.causes).toContain(original)
    expect(failure.causes.some(cause => cause.operation === "read_events" && cause.type === "protocol_error")).toBe(true)
  }
})
