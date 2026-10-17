import type { ComputerActionToolName, RenderToolName, RenderToolPayloadMap } from "../tool_renderer.types.js"
import type { TerminalRenderPayload } from "../tools/terminal/types.js"

const computerActionNames: readonly string[] = [
  "ComputerMovePoint", "ComputerLeftClickPoint", "ComputerRightClickPoint",
  "ComputerDoubleClickPoint", "ComputerScrollPoint", "ComputerTypeTextPoint",
  "ComputerPressKeyPoint", "ComputerDragPoint",
  "ComputerMoveElement", "ComputerLeftClickElement", "ComputerRightClickElement",
  "ComputerDoubleClickElement", "ComputerScrollElement", "ComputerTypeTextElement",
  "ComputerPressKeyElement", "ComputerDragElement",
]
export function isTerminalPayload(payload: RenderToolPayloadMap[RenderToolName]): payload is TerminalRenderPayload {
  return "action" in payload && "arguments" in payload && "result" in payload && "success" in payload
}

export function isSummaryPayload(payload: RenderToolPayloadMap[RenderToolName]): payload is RenderToolPayloadMap["summary"] {
  if (!("status" in payload)) return false
  if (payload.status === "completed" || payload.status === "failed") return true
  return payload.status === "running" && "startedAtMs" in payload && "seconds" in payload
}

/** Check the UI contract before narrowing a generic tool payload. */
export function matchesToolPayload<K extends RenderToolName>(
  name: K, payload: RenderToolPayloadMap[RenderToolName],
): payload is RenderToolPayloadMap[K] {
  if (computerActionNames.includes(name)) {
    return "window" in payload && "target" in payload && "action" in payload && "success" in payload
  }
  switch (name) {
    case "ComputerRegisterSession":
    case "ComputerCancelSession": return "active" in payload && "success" in payload
    case "ComputerListElements": return "window" in payload && "elements" in payload && "truncated" in payload && "success" in payload
    case "ComputerScreenshotWindow": return "window" in payload && "image" in payload && "success" in payload
    case "ComputerGetWindow": return "window" in payload && "info" in payload && "elements" in payload && "success" in payload
    case "ComputerScanWindows": return "windows" in payload && "success" in payload
    case "view_image": return "source" in payload && "sourceKind" in payload
      && "image" in payload && "success" in payload
    case "read": return "filePath" in payload && "offset" in payload && "limit" in payload && "success" in payload
    case "write": return "content" in payload && "path" in payload && "success" in payload
    case "edit":
    case "edit_file": return "oldContent" in payload && "startLine" in payload && "success" in payload
    case "glob": return "pattern" in payload && "result" in payload && !("include" in payload)
    case "grep": return "pattern" in payload && "include" in payload && "result" in payload
    case "web":
    case "webfetch": return "action" in payload && "target" in payload && "result" in payload
    case "todo_write":
    case "todowrite": return "todos" in payload && "success" in payload
    default: return false
  }
}


export function isComputerActionName(name: string): name is ComputerActionToolName {
  return computerActionNames.includes(name)
}
