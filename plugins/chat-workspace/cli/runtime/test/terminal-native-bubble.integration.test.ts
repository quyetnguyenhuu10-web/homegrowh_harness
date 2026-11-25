import { test, expect } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { join, resolve } from "node:path"
import { HubChannel } from "@hh/message-hub/channel"
import { createTerminalBridge } from "../src/package/terminal-bridge.js"
import { createTerminalToolStream } from "../src/package/terminal-tool-stream.public.js"
import { createUiHubOutbound } from "../src/package/ui-hub-outbound.js"
import { is_hh_error, normalize_error } from "@hh/error-contract"
import { createHostChatRenderBuffer } from "../src/package/host-ui-buffers.js"
import { createTuiHubRuntime } from "../../tui/src/chat_container/container.public.js"

const repo = resolve(import.meta.dir, "../../../../..")
const executable = join(repo, "executable", "homegrowth_harness.exe")
const probe = join(repo, "build", "Debug", "sessions_v2_terminal_resident_probe.exe")
const runtimePath = join(repo, "configs", "runtimev2.toml")

test.skipIf(process.platform !== "win32" || !existsSync(executable) || !existsSync(probe)
  || process.env.HH_TEST_NATIVE_TERMINAL !== "1")(
  "Real ConPTY command finishes before Host subscription, then replays into TUI bubble and commits once", async () => {
    const ownerId = "pty-" + randomUUID()
    const workspace = await mkdtemp(join(repo, "build", "pty-bubble-integration-"))
    const hub = await HubChannel.own(`\\\\.\\pipe\\hh-pty-bubble-${randomUUID()}`, executable)
    const errors: unknown[] = []
    const saved: string[] = []
    const outward = createUiHubOutbound(hub, ownerId, error => errors.push(error), is_hh_error)
    let receiver: HubChannel | undefined
    let tui: ReturnType<typeof createTuiHubRuntime> | undefined
    let bridge: ReturnType<typeof createTerminalBridge> | undefined
    let stream: ReturnType<typeof createTerminalToolStream> | undefined
    try {
      await outward.activate()
      receiver = await HubChannel.connect(hub.endpoint, executable)
      tui = createTuiHubRuntime(receiver, ownerId)
      await outward.awaitUiReady()
      await outward.publishInit({
        models: [{ model_id: "fixture", name: "Fixture", provider: "fixture" }],
        activeModelId: "fixture", accessOptions: [{ id: "none", description: "none" }],
      })
      await tui.ready
      const rows = createHostChatRenderBuffer()
      outward.publishRender(rows)
      stream = createTerminalToolStream({
        database: {
          async saveTerminalResult(_directory, _file, terminalId, commandId, output) {
            saved.push(`${terminalId}:${commandId}:${output}`)
          },
        },
        location: () => ({ directory: workspace, file: "conversation.db" }),
        renderBuffer: rows,
        onError: error => errors.push(error),
      })
      const child = spawnSync(probe, ["start", ownerId, workspace, runtimePath], {
        cwd: repo, encoding: "utf8", timeout: 15000,
      })
      if (child.status !== 0) throw new Error(`Native probe failed: ${child.stderr || child.stdout}`)
      const output = JSON.parse(child.stdout.trim()) as {
        ok: boolean; value: { terminalId: string; commandId: number }
      }
      expect(output.ok).toBe(true)
      expect(output.value.commandId).toBe(1)
      rows.push({ id: "native-cmd-1", type: "tool", name: "TerminalRun", payload: {
        action: "run", arguments: { command: "echo RESIDENT_READY" },
        result: output.value, success: true,
      } })
      // PTY process has exited; only NOW subscribe to the native daemon.
      bridge = createTerminalBridge({
        isError: is_hh_error, normalizeError: normalize_error,
        connectHub: (hubEndpoint, hubExecutable) => HubChannel.connect(hubEndpoint, hubExecutable),
        ownerId, workspace, runtimePath,
        conversationDbPath: join(workspace, "conversation-data", ownerId),
        networkAccess: () => "none",
        onCommandFrame: frame => stream?.onFrame(frame),
        onError: error => errors.push(error),
      })
      bridge.start()
      const deadline = Date.now() + 12000
      let completed = false
      while (Date.now() < deadline) {
        const row = tui.renderBuffer.snapshot()[0]
        if (row?.type === "tool" && row.name === "TerminalRun" && row.payload.stream?.completed) {
          const actual = Buffer.from(row.payload.stream.ansiBase64, "base64").toString()
          expect(actual).toContain("RESIDENT_READY")
          completed = true
          break
        }
        await Bun.sleep(50)
      }
      expect(completed).toBe(true)
      await stream.close()
      expect(saved).toHaveLength(1)
      expect(tui.renderBuffer.snapshot()).toHaveLength(1)
      expect(errors).toEqual([])
    } finally {
      bridge?.stop()
      try { await bridge?.shutdown() } catch (error) { errors.push(error) }
      await stream?.close()
      outward.stop()
      tui?.stop()
      receiver?.close()
      hub.close()
      await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 })
    }
  }, 45000,
)
