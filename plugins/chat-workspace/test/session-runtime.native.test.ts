import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { resolve } from "node:path"
import { createLibraryRegistry } from "../../../backend/src/runtime.public.js"
import { object } from "@hh/desktop-protocol"

const root = resolve(import.meta.dir, "../../..")
const executable = resolve(root, "executable/homegrowth_harness.exe")
const settings = resolve(root, "configs/runtimev2.toml")

test.skipIf(process.platform !== "win32" || !existsSync(executable) || process.env.HH_TEST_NATIVE_RUNTIME !== "1")(
  "native direct library keeps one runtime across leases and permits Cancel while stream_event is waiting", async () => {
    const clients = [createLibraryRegistry(), createLibraryRegistry()]
    let runtimeId: number | bigint | undefined
    let runtime: Awaited<ReturnType<typeof clients[0]["resolve"]>>["value"] | undefined
    const closeRuntime = async () => {
      if (runtimeId === undefined || !runtime) return
      const closed = await runtime.invoke("close_runtime", { runtime_id: runtimeId })
      if (closed.error !== null) throw closed.error
    }
    try {
      const first = await clients[0].resolve("session.runtime")
      const second = await clients[1].resolve("session.runtime")
      if (first.error) throw first.error
      if (second.error) throw second.error
      expect(first.value).not.toBe(second.value)
      runtime = first.value
      const call = async (name: string, input: Record<string, unknown>) => {
        const result = await first.value.invoke(name, input)
        if (result.error !== null) throw result.error
        return result.value
      }
      const owner = `direct-lease-${randomUUID()}`
      const opened = await call("open_persistent_runtime", { settings_path: settings, terminal_owner_id: owner })
      if (!object(opened) || (typeof opened.runtime_id !== "bigint" && typeof opened.runtime_id !== "number")) throw Error("Missing runtime identity")
      runtimeId = opened.runtime_id
      expect(opened.next_command_id).toBe(1n)
      const busy = await second.value.invoke("open_persistent_runtime", { settings_path: settings, terminal_owner_id: owner })
      expect(busy.error?.type).toBe("state_error")
      const config = {
        model: { id: "fixture", url: "https://api.openai.com/v1/chat/completions", credential_signature: "fixture-unused" },
        protocol: { registry_path: resolve(root, "configs/model_protocol.json") },
        conversation: { history: [], current: { messages: [{ role: "user", content: "fixture" }] }, compaction_prompt: "", terminal_owner_id: owner },
        tools: { definitions: [], result_timeout_ms: 1000 },
        context: { limit_tokens: 1000000, compact_threshold_tokens: 1000000 },
        runtime: { workspace_path: root, runtime_path: settings, session_timeout_ms: -1, network_access: "none" },
      }
      const denied = await second.value.invoke("register_session", { runtime_id: runtimeId, command_id: 1n,
        config: { ...config, conversation: { ...config.conversation, terminal_owner_id: "another-owner" } } })
      expect(denied.error?.type).toBe("permission_denied")
      await call("register_session", { runtime_id: runtimeId, command_id: 1n, config })
      const premature = await second.value.invoke("release_persistent_runtime", { runtime_id: runtimeId })
      expect(premature.error?.type).toBe("state_error")
      await call("close", { runtime_id: runtimeId, command_id: 2n })
      await call("release_persistent_runtime", { runtime_id: runtimeId })
      const reused = await second.value.invoke("open_persistent_runtime", { settings_path: settings, terminal_owner_id: owner })
      expect(reused).toMatchObject({ error: null, value: { runtime_id: runtimeId, next_command_id: 3n } })
      await call("register_session", { runtime_id: runtimeId, command_id: 3n, config })
      // Start a blocking stream read before cancellation to prove that a
      // separate direct-library caller can cancel the native process in time.
      const cancelled = (async () => {
        for (let index = 0; index < 30; index++) {
          const raw = await call("stream_event", { runtime_id: runtimeId })
          if (Array.isArray(raw) && raw[2] === "sessions_v2" && raw[4] === "cancel_finished") return
          if (raw === null) throw Error("Runtime ended before cancel_finished")
        }
        throw Error("Missing cancel_finished")
      })()
      // Observe a failure even if submitting Cancel fails before the await below.
      void cancelled.catch(() => {})
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([(async () => {
          const submitted = await second.value.invoke("cancel_session", { runtime_id: runtimeId, command_id: 4n })
          expect(submitted).toMatchObject({ error: null, value: { submitted: true } })
          await cancelled
        })(), new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Error("Native Session cancellation timed out")), 8000)
        })])
      } finally { if (timer) clearTimeout(timer) }
      await call("release_persistent_runtime", { runtime_id: runtimeId })
      const afterCancel = await call("open_persistent_runtime", { settings_path: settings, terminal_owner_id: owner })
      expect(afterCancel).toMatchObject({ runtime_id: runtimeId, next_command_id: 5n })
      await call("register_session", { runtime_id: runtimeId, command_id: 5n, config })
      await call("close", { runtime_id: runtimeId, command_id: 6n })
      await call("release_persistent_runtime", { runtime_id: runtimeId })
    } finally {
      try {
        await closeRuntime()
      } finally {
        for (const client of clients) client.close()
      }
    }
  }, 45000,
)
