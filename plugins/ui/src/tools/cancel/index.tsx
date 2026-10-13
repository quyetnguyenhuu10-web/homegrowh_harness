import type { CancelRenderPayload } from "../../chat_container/types.js"
import { ToolFrame } from "../common.js"
export function cancelStatusText(state: CancelRenderPayload) {
  return state.status === "running" ? "Đang đóng phiên" : state.status === "completed" ? "Đóng thành công" : `Đóng thất bại: ${state.error.message}`
}
/** Same TUI cancelTool(state) API. */
export function cancelTool(state: CancelRenderPayload) {
  return <ToolFrame title={state.status === "running" ? "Stopping session" : state.status === "completed" ? "Session stopped" : "Stop session failed"}
    icon="circle-stop" outcome={state.status === "failed" ? "Error" : state.status === "running" ? "In progress" : "Done"}
    preview={state.status === "failed" ? <span>{state.error.message}</span> : undefined}
    status={state.status} collapsible={false}/>
}
