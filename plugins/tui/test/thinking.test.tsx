/** @jsxImportSource @opentui/solid */

import { createCliRenderer } from "@opentui/core"
import { render } from "@opentui/solid"

import { thinking } from "../src/status_response/thinking.js"

const renderer = await createCliRenderer({
  targetFps: 30,
  gatherStats: false,
  exitOnCtrlC: true,
  clearOnShutdown: true,
  useMouse: true,
  backgroundColor: "#0b0d10",
})

await render(
  () => (
    <box width="100%" height="100%" flexDirection="column">
      {thinking(
        "Read the current events, determine which state should be rendered, then keep the reasoning content directly below the status row.",
        7,
      )}
    </box>
  ),
  renderer,
)
