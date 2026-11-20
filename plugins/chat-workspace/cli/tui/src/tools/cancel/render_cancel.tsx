/** @jsxImportSource @opentui/solid */

import type { JSX } from "@opentui/solid"

import type { CancelRenderPayload } from "./types.js"
export type { CancelRenderPayload } from "./types.js";

export function cancelStatusText(state: CancelRenderPayload): string {
  if (state.status === "running") return "Đang đóng phiên"
  if (state.status === "completed") return "Đóng thành công"
  return `Đóng thất bại: ${state.error.message}`
}

export function cancelTool(state: CancelRenderPayload): JSX.Element {
  return (
    <box width="100%" flexShrink={0} flexDirection="column" paddingLeft={3} marginTop={1}>
      <box flexDirection="row" gap={1}>
        <text fg={state.status === "failed" ? "#f87171" : "#e8ecf4"}>
          {state.status === "running" ? "◌" : state.status === "completed" ? "✓" : "×"}
        </text>
        <text fg={state.status === "failed" ? "#f87171" : "#9ca3b0"}>{cancelStatusText(state)}</text>
      </box>
    </box>
  )
}
