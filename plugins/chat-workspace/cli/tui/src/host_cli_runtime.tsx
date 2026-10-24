/** @jsxImportSource @opentui/solid */
import { createCliRenderer } from "@opentui/core"
import { render } from "@opentui/solid"
import { HubChannel } from "../../../../../lib/message_hub/ts/hub-channel.js"
import { createChatContainer } from "./chat_container/index.js"
import { createTuiHubRuntime } from "./host_cli_hub.js"

async function bootstrap() {
  const endpoint = process.env.HH_TUI_HUB_ENDPOINT
  const executable = process.env.HH_TUI_HUB_EXECUTABLE
  const conversationId = process.env.HH_TUI_CONVERSATION_ID
  if (!endpoint || !executable || !conversationId)
    throw new Error("TUI requires HH_TUI_HUB_ENDPOINT, HH_TUI_HUB_EXECUTABLE, HH_TUI_CONVERSATION_ID")

  const connection = await HubChannel.connect(endpoint, executable)
  const ui = createTuiHubRuntime(connection, conversationId)
  let renderer: Awaited<ReturnType<typeof createCliRenderer>> | undefined
  try {
    // Every address is registered before readiness is announced to the Host.
    // Only the Host-supplied init may decide the model/access selections.
    const init = await ui.ready
    renderer = await createCliRenderer({
      targetFps: 30,
      gatherStats: false,
      exitOnCtrlC: true,
      clearOnShutdown: true,
      useMouse: true,
      backgroundColor: "#0b0d10",
      // A Solid render failure must be visible instead of leaving a black TUI.
      openConsoleOnError: true,
    })
    renderer.on("destroy", () => {
      ui.stop()
    })
    await render(() => createChatContainer({
        renderBuffer: ui.renderBuffer,
        inputBuffer: ui.inputBuffer,
        requestBuffer: ui.requestBuffer,
        activityBuffer: ui.activityBuffer,
        placeholder: init.placeholder ?? "Nhập message...",
        menuData: {
          models: init.models,
          activeModelId: init.activeModelId,
          accessOptions: init.accessOptions,
          activeAccessId: init.activeAccessId,
          contextUsageBuffer: ui.contextUsageBuffer,
        },
    }), renderer)
  } catch (error) {
    // Restore the terminal before reporting the original exception to stderr.
    renderer?.destroy()
    ui.stop()
    throw error
  }
}

try {
  await bootstrap()
} catch (error) {
  // Initialization can fail before a TUI renderer exists; signal a process
  // failure to the parent, preserving the original reason in stderr.
  console.error("TUI bootstrap failed:", error)
  process.exitCode = 1
}
