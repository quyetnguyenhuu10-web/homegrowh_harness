import { expect, test } from "bun:test"
import { mkdtemp, rm, access } from "node:fs/promises"
import { spawnSync } from "node:child_process"
import { join, resolve } from "node:path"
import { createTerminalDisplayBuffer } from "../../tui/src/terminal/buffers.js"
import { createTerminalBridge } from "../src/package/terminal-bridge.js"
import { is_hh_error, normalize_error } from "@hh/error-contract"
import { HubChannel } from "@hh/message-hub/channel"

// Explicit native test: uses a disposable sandbox, Windows ConPTY and the
// compiled terminal_runtime_v2.exe. Never launch inside ordinary fast tests.
const repo = resolve(import.meta.dir, "../../../../..")
const executable = process.env.HH_TERMINAL_PROBE
  ?? join(repo, "executable", "sessions_v2_terminal_resident_probe.exe")
const runtimePath = join(repo, "configs", "runtimev2.toml")

test.skipIf(process.platform !== "win32" || process.env.HH_TEST_NATIVE_TERMINAL !== "1")(
  "Host live stream and raw input survive Host disconnect without UI replay", async () => {
    await access(executable)
    const workspace = await mkdtemp(join(repo, "build", "terminal-live-fixture-"))
    const ownerId = "live-fixture-" + crypto.randomUUID()
    const probe = (action: string, terminalId?: string): Record<string, unknown> => {
      const result = spawnSync(executable,
        [action, ownerId, workspace, runtimePath, ...(terminalId ? [terminalId] : [])],
        { cwd: repo, encoding: "utf8", timeout: 20000 })
      if (result.error || result.status !== 0)
        throw new Error(`probe ${action}: ${result.error ?? result.stderr + result.stdout}`)
      return JSON.parse(result.stdout.trim()) as Record<string, unknown>
    }
    let waitStage = "unknown"
    const wait = async (ready: () => boolean, ms = 12000) => {
      const until = Date.now() + ms
      while (Date.now() < until) {
        if (ready()) return
        await Bun.sleep(50)
      }
      throw new Error(`Timed out waiting for terminal ${waitStage}; errors=${JSON.stringify(errors)}`)
    }
    const events: string[] = []
    const streamEvents: string[] = []
    const errors: unknown[] = []
    const display = createTerminalDisplayBuffer()
    const unsubscribe = display.subscribe(event => {
      if (event.type === "output") events.push(new TextDecoder().decode(event.bytes))
    })
    const makeBridge = () => createTerminalBridge({
      isError: is_hh_error, normalizeError: normalize_error,
      connectHub: (hubEndpoint, hubExecutable) => HubChannel.connect(hubEndpoint, hubExecutable),
      // Session canonicalizes workspace. Host may pass a lexical alias.
      ownerId, workspace: workspace + "\\.", runtimePath,
      conversationDbPath: join(workspace, "conversation-data", ownerId),
      networkAccess: () => "none",
      // Native stream consumer is independent of the removed TUI panel.
      onOutput: (_id, bytes) => { streamEvents.push(new TextDecoder().decode(bytes)) },
      displayBuffer: display, onError: error => errors.push(error),
    })
    let bridge = makeBridge()
    try {
      // The Host opens first; no runtime exists yet. Initial ENOENT is an
      // expected empty-state, not an error, and must recover without restart.
      bridge.start()
      await Bun.sleep(1100)
      expect(errors).toEqual([])
      expect(display.snapshot()).toEqual([])
      // The first native client now starts the resident runtime via a
      // TerminalList. Listing must NOT freeze UI's timeout as owner policy.
      probe("list")
      await Bun.sleep(400) // subscribe before launching the shell
      // Session V2's runtimev2.toml has timeout=-1 -> UINT32_MAX.
      // Previously a Host-listed owner was permanently frozen at 10000,
      // and this call returned a false permission_denied.
      const started = probe("model_start")
      const terminalId = (started.value as { terminalId: string }).terminalId
      waitStage = "metadata"
      await wait(() => display.snapshot().some(item => item.terminalId === terminalId))
      // Timeout is not an ACL. But a genuinely different workspace must
      // still fail closed and include the mismatched field in HHError.data.
      const foreignWorkspace = await mkdtemp(join(repo, "build", "foreign-terminal-owner-"))
      try {
        const denied = spawnSync(executable,
          ["list", ownerId, foreignWorkspace, runtimePath],
          { cwd: repo, encoding: "utf8", timeout: 20000 })
        expect(denied.status).toBe(1)
        const result = JSON.parse(denied.stdout.trim()) as {
          ok: boolean
          error: { source: string; type: string; data: { field: string }[] }
        }
        expect(result.error).toMatchObject({
          source: "terminal_runtime", type: "permission_denied",
        })
        expect(result.error.data).toContainEqual({ field: "workspace" })
      } finally {
        await rm(foreignWorkspace, { recursive: true, force: true })
      }
      bridge.requestBuffer.push({ type: "attach", terminalId })
      bridge.requestBuffer.push({
        type: "input", terminalId, source: "input",
        bytes: new TextEncoder().encode("echo USER_STREAM_1\r"),
      })
      waitStage = "USER_STREAM_1"
      await wait(() => events.join("").includes("USER_STREAM_1"))
      expect(streamEvents.join("")).toContain("USER_STREAM_1")
      expect((probe("status", terminalId).value as { running: boolean }).running).toBe(true)
      bridge.stop()
      // No screen/ANSI data persisted in DisplayBuffer, only metadata.
      expect(display.snapshot().map(item => item.terminalId)).toContain(terminalId)
      events.length = 0
      bridge = makeBridge()
      bridge.start()
      await Bun.sleep(350)
      expect(events).toEqual([]) // no UI replay after restarting client
      bridge.requestBuffer.push({ type: "attach", terminalId })
      bridge.requestBuffer.push({
        type: "input", terminalId, source: "input",
        bytes: new TextEncoder().encode("echo USER_STREAM_2\r"),
      })
      waitStage = "USER_STREAM_2"
      await wait(() => events.join("").includes("USER_STREAM_2"))
      expect(streamEvents.join("")).toContain("USER_STREAM_2")
      expect((probe("status", terminalId).value as { running: boolean }).running).toBe(true)
      expect(errors).toEqual([])
    } finally {
      bridge.stop()
      unsubscribe()
      probe("cleanup")
      // ConPTY shell/launcher handles may linger briefly on Windows even
      // after the daemon has acknowledged its native worker shutdown.
      await Bun.sleep(600)
      try {
        await rm(workspace, { recursive: true, force: true, maxRetries: 15, retryDelay: 500 })
      } catch (error) {
        // Removing a disposable fixture must not overwrite the actual live
        // stream result. Report any lingering Windows handle explicitly.
        console.warn("Native fixture workspace cleanup was deferred:", error)
      }
    }
  },
  60000,
)
