import { expect, test } from "bun:test"
import { createTerminalBridge } from "../src/package/terminal-bridge.js"

test("terminal native stream bridge starts without any TUI panel or display buffer", async () => {
  // This owner has never had a resident daemon; do not spawn a terminal.
  const ownerId = "absent-terminal-" + crypto.randomUUID()
  const errors: unknown[] = []
  const bridge = createTerminalBridge({
    ownerId,
    workspace: "D:\\terminal-startup-test",
    runtimePath: "D:\\terminal-startup-test\\runtimev2.toml",
    conversationDbPath: "D:\\terminal-startup-test\\" + ownerId,
    networkAccess: () => "none",
    onError: error => errors.push(error),
  })
  try {
    bridge.start()
    // Observe more than one metadata poll and live-stream retry.
    await Bun.sleep(1150)
    expect(errors).toEqual([])
  } finally {
    bridge.stop()
    await bridge.shutdown()
  }
}, 5000)
