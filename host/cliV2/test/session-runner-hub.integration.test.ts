import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { resolve } from "node:path"
import { HubChannel } from "../src/package/hub-channel.js"
import { createHubRunnerWorker } from "../src/package/session-runner.hub-transport.js"
import { startPluginHubService } from "../src/lib/plugin-hub-client.js"
import { createSessionRunnerTransport } from "../src/package/session-runner.public.js"
import type { PreparedSessionConfig } from "../src/lib/session-config-api.js"
import type { SessionEvent } from "../src/package/session-runner-local.js"

const executable = resolve(import.meta.dir, "../../../executable/homegrowth_harness.exe")

test.skipIf(process.platform !== "win32" || !existsSync(executable)
  || process.env.HH_TEST_NATIVE_SESSION_RUNNER_HUB !== "1")(
  "Session Runner Worker routes ready, handoff failure and EventPort envelope through Message Hub",
  async () => {
    const hub = await HubChannel.own(`\\\\.\\pipe\\hh-session-worker-${randomUUID()}`, executable)
    const pluginService = await startPluginHubService(hub)
    try {
      const transport = createSessionRunnerTransport(await createHubRunnerWorker(hub))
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
      try { await pluginService.close() } finally { hub.close() }
    }
  }, 15000,
)
