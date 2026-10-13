import { expect, test } from "bun:test"
import { createTerminalDisplayBuffer } from "../../../plugins/tui/src/terminal/buffers.js"
import { createTerminalBridge } from "../src/package/terminal-bridge.js"

test("a conversation with no TerminalRun has an empty panel, not a connect ENOENT banner", async () => {
  // This owner has never had a resident daemon; do not spawn a terminal.
  const ownerId = "absent-terminal-" + crypto.randomUUID()
  const displayBuffer = createTerminalDisplayBuffer()
  const errors: unknown[] = []
  const bridge = createTerminalBridge({
    ownerId,
    workspace: "D:\\terminal-startup-test",
    runtimePath: "D:\\terminal-startup-test\\runtimev2.toml",
    networkAccess: () => "none",
    displayBuffer,
    onError: error => errors.push(error),
  })
  try {
    bridge.start()
    // Observe more than one metadata poll and live-stream retry.
    await Bun.sleep(1150)
    expect(errors).toEqual([])
    expect(displayBuffer.snapshot()).toEqual([])
  } finally {
    bridge.stop()
  }
}, 5000)
