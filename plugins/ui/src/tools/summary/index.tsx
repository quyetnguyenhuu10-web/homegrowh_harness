import type { RenderToolPayloadMap } from "../../tool_renderer.js"
import { ToolFrame } from "../common.js"
/** Same TUI summaryTool(state) API. */
export function summaryTool(state: RenderToolPayloadMap["summary"]) {
  return <ToolFrame title={state.status === "failed" ? "Context compression failed"
    : state.status === "completed" ? "Context compressed" : "Compressing context"}
    icon="layers-3"
    outcome={state.seconds === undefined ? undefined : `${state.seconds}s`}
    status={state.status} collapsible={false}/>
}
