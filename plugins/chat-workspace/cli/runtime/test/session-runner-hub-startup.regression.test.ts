import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { is_hh_error } from "../../../../../package/error_contract/error.mjs"

const executable = resolve(import.meta.dir, "../../../../../executable/homegrowth_harness.exe")

test.skipIf(process.platform !== "win32" || !existsSync(executable))(
  "Session Worker forwards Hub connect HHError without stringifying it",
  async () => {
    const endpoint = String.raw`\\.\pipe\hh-missing-` + randomUUID()
    const worker = new Worker(new URL("../src/package/host_chat.public.ts", import.meta.url).href, {
      env: {
        ...process.env,
        HH_HOST_SESSION_WORKER: "1",
        HH_RUNNER_HUB_ENDPOINT: endpoint,
        HH_RUNNER_HUB_EXECUTABLE: executable,
        HH_RUNNER_REQUESTS_ADDRESS: "test.runner.requests",
        HH_RUNNER_RESPONSES_ADDRESS: "test.runner.responses",
      },
    })
    try {
      const response = await Promise.race([
        new Promise<unknown>((resolveMessage, reject) => {
          worker.onmessage = event => resolveMessage(event.data)
          worker.onerror = event => reject(new Error(event.message))
        }),
        Bun.sleep(4000).then(() => { throw new Error("Worker did not report Hub connection failure") }),
      ])
      expect(response).toMatchObject({ type: "hub_transport_failure" })
      const native = (response as { error: unknown }).error
      expect(is_hh_error(native)).toBe(true)
      expect(native).toMatchObject({
        source: "message_hub",
        operation: "connect",
        type: "system_error",
        message: "CreateFileW failed",
        data: [{ api: "CreateFileW", code: 2 }],
        causes: [],
      })
    } finally {
      worker.terminate()
    }
  },
  8000,
)
