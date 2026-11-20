import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { resolve } from "node:path"
import { HubChannel } from "@hh/message-hub/channel"
import { createHubRunnerWorker } from "../src/package/session-runner.hub-transport.js"
import { normalize_error } from "@hh/error-contract"
import { createSessionRunnerTransport, spawnSessionWorker } from "../src/package/host_chat.public.js"
import type { PreparedSessionConfig } from "../src/lib/session-config-api.js"
import type { SessionEvent } from "../src/package/session-runner-local.contract.js"

const executable = resolve(import.meta.dir, "../../../../../executable/homegrowth_harness.exe")

test("Hub runner delegates Worker creation to its Public owner with isolated addresses", async () => {
  let environment: NodeJS.ProcessEnv | undefined
  let registeredAddress = ""
  const worker = { onmessage: null, onerror: null, unref() {} } as unknown as Worker
  const hub = {
    endpoint: "test-hub-endpoint",
    executable: "test-hub-executable",
    async register(address: string) { registeredAddress = address; return "response-handle" },
    async send() { return "message-id" },
    async receive(): Promise<never> { return new Promise(() => {}) },
  }
  const transport = await createHubRunnerWorker(hub, env => {
    environment = env
    return worker
  }, normalize_error)
  expect(environment).toMatchObject({
    HH_RUNNER_HUB_ENDPOINT: hub.endpoint,
    HH_RUNNER_HUB_EXECUTABLE: hub.executable,
  })
  expect(environment?.HH_RUNNER_REQUESTS_ADDRESS).toMatch(/^host\.runner\.[\w-]+\.requests$/)
  expect(environment?.HH_RUNNER_RESPONSES_ADDRESS).toBe(registeredAddress)
  expect(transport.unref()).toBeUndefined()
})

test.skipIf(process.platform !== "win32" || !existsSync(executable)
  || process.env.HH_TEST_NATIVE_SESSION_RUNNER_HUB !== "1")(
  "Session Runner Worker routes ready, handoff failure and EventPort envelope through Message Hub",
  async () => {
    const hub = await HubChannel.own(`\\\\.\\pipe\\hh-session-worker-${randomUUID()}`, executable)
    try {
      const transport = createSessionRunnerTransport(await createHubRunnerWorker(hub, spawnSessionWorker, normalize_error))
      await transport.prepareSessionRunner()
      const events: SessionEvent[] = []
      // Deliberately invalid: verify Worker correlation and error forwarding
      // without launching provider/network/Session executable or touching DB.
      const invalidConfig = {} as PreparedSessionConfig
      let failure: unknown = null
      try {
        await Promise.race([transport.runSessionModel(invalidConfig, {
          push(...batch) { events.push(...batch); return batch.length },
        }), Bun.sleep(4000).then(() => { throw new Error("Runner response timed out after worker accepted run") })])
      } catch (error) { failure = error }
      expect(failure).toMatchObject({ source: "host_session_worker", operation: "run_session" })
      expect(events.map(event => event.type)).toContain("session_handoff_failed")
    } finally {
      hub.close()
    }
  }, 15000,
)
