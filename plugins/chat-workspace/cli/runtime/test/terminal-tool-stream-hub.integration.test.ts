import { test, expect } from "bun:test"
import { existsSync } from "node:fs"
import { randomUUID } from "node:crypto"
import { resolve } from "node:path"
import { HubChannel } from "@hh/message-hub/channel"
import { createUiHubOutbound } from "../src/package/ui-hub-outbound.js"
import { is_hh_error } from "@hh/error-contract"
import { createHostChatRenderBuffer } from "../src/package/host-ui-buffers.js"
import { createTerminalToolStream } from "../src/package/terminal-tool-stream.public.js"
import { createTuiHubRuntime } from "../../tui/src/chat_container/container.public.js"

const executable = resolve(import.meta.dir, "../../../../../executable/homegrowth_harness.exe")

test.skipIf(process.platform !== "win32" || !existsSync(executable)
  || process.env.HH_TEST_NATIVE_UI_HUB !== "1")(
  "PTY frames reach the same TerminalRun/Write bubble over real Host→TUI Message Hub", async () => {
    const id = "term-render-" + randomUUID()
    const hub = await HubChannel.own(`\\\\.\\pipe\\hh-terminal-bubble-${randomUUID()}`, executable)
    const errors: unknown[] = []
    const outbound = createUiHubOutbound(hub, id, error => errors.push(error), is_hh_error)
    let tui: ReturnType<typeof createTuiHubRuntime> | undefined
    let incoming: HubChannel | undefined
    let terminal: ReturnType<typeof createTerminalToolStream> | undefined
    const dbCommits: string[] = []
    try {
      await outbound.activate()
      incoming = await HubChannel.connect(hub.endpoint, executable)
      tui = createTuiHubRuntime(incoming, id)
      await outbound.awaitUiReady()
      await outbound.publishInit({
        models: [{ model_id: "demo", provider: "fixture", name: "Fixture" }],
        activeModelId: "demo", accessOptions: [{ id: "none", description: "none" }],
      })
      await tui.ready
      const rows = createHostChatRenderBuffer()
      outbound.publishRender(rows)
      terminal = createTerminalToolStream({
        database: { async saveTerminalResult(_dir, _file, terminalId, commandId, base64) {
          dbCommits.push(`${terminalId}:${commandId}:${base64.length}`)
        } },
        location: () => ({ directory: ".", file: "conversation.db" }),
        renderBuffer: rows, onError: error => errors.push(error),
      })
      const ansi = Buffer.from("\\x1b[33mRUNNING\\x1b[0m")
      // The native command can emit PTY frames before Session publishes the tool result.
      terminal.onFrame({ terminalId: "t-1", commandId: 8, bytes: ansi, completed: false })
      rows.push({ id: "db-tool-8", type: "tool", name: "TerminalWrite", payload: {
        action: "write", arguments: { command: "bun test" },
        result: { terminalId: "t-1", commandId: 8 }, success: true,
      } })
      const awaitRow = async (completed: boolean) => {
        const deadline = Date.now() + 5000
        while (Date.now() < deadline) {
          const current = tui!.renderBuffer.snapshot()
          const row = current[0]
          if (row?.type === "tool" && row.name === "TerminalWrite"
            && row.payload.stream?.ansiBase64 === ansi.toString("base64")
            && row.payload.stream.completed === completed) return
          await Bun.sleep(10)
        }
        throw new Error("Terminal tool bubble did not receive stream update through Message Hub")
      }
      await awaitRow(false)
      expect(dbCommits).toEqual([])
      terminal.onFrame({ terminalId: "t-1", commandId: 8, bytes: new Uint8Array(0), completed: true })
      await awaitRow(true)
      await terminal.close()
      expect(dbCommits).toHaveLength(1)
      expect(tui.renderBuffer.snapshot()).toHaveLength(1)
      expect(errors).toEqual([])
    } finally {
      await terminal?.close()
      outbound.stop()
      tui?.stop()
      incoming?.close()
      hub.close()
    }
  }, 20000,
)
