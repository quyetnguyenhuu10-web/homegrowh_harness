/** @jsxImportSource @opentui/solid */

import type { JSX } from "@opentui/solid"

import type { RenderToolPayloadMap } from "../../tool_renderer.types.js"

const theme = {
  toolTitle: "#e8ecf4",
  toolOutput: "#9ca3b0",
} as const

export function summaryTool(state: RenderToolPayloadMap["summary"]): JSX.Element {
  return (
    <box width="100%" flexShrink={0} flexDirection="column" paddingLeft={3} marginTop={1}>
      <box flexDirection="row" gap={1}>
        <text fg={theme.toolTitle}>{state.status === "running" ? "◌" : state.status === "failed" ? "×" : "•"}</text>
        <text fg={theme.toolOutput}>
          {`${state.status === "failed" ? "Compacting context failed" : "Compacting context"}${state.seconds === undefined ? "" : ` (${state.seconds}s)`}`}
        </text>
      </box>
    </box>
  )
}
