import type { ReactElement } from "react"
import type { ChatRenderItem, TerminalRequestBuffer } from "./chat_container/types.js"
import { cancelTool } from "./tools/cancel/render_cancel.js"
import { read } from "./tools/read/render_read.js"
import { write } from "./tools/write/render_write.js"
import { edit } from "./tools/edit/render_edit.js"
import { shell } from "./tools/shell/render_shell.js"
import { glob } from "./tools/glob/render_glob.js"
import { grep } from "./tools/grep/render_grep.js"
import { web } from "./tools/web/render_web.js"
import { todoWriteTool } from "./tools/todo_write/render_todo_write.js"
import { summaryTool } from "./tools/summary/render_summary.js"
import { terminal } from "./tools/terminal/render_terminal.js"
import { terminalManager } from "./tools/terminal/render_manager.js"
import { viewImage } from "./tools/view_image/render_view_image.js"
import { computerUseTool } from "./tools/computer_use/render_computer_use.js"
import type {
  CancelRenderPayload, GlobResult, GrepResult, RenderToolName, RenderToolPayloadMap,
  SummaryPayload, TerminalRenderPayload,
} from "./tool_renderer.types.js"
export type { RenderToolName, RenderToolPayloadMap } from "./tool_renderer.types.js"

function isTerminalPayload(value: RenderToolPayloadMap[RenderToolName]): value is TerminalRenderPayload {
  return "action" in value && "arguments" in value && "result" in value && "success" in value
}
function isCancelPayload(value: RenderToolPayloadMap[RenderToolName]): value is CancelRenderPayload {
  return "status" in value && (value.status === "running" || value.status === "completed")
}
function isSummaryPayload(value: RenderToolPayloadMap[RenderToolName]): value is SummaryPayload {
  return "status" in value && (value.status === "finish" || value.status === "completed"
    || value.status === "running" || value.status === "runing")
}
function isGlobResult(value: GlobResult | GrepResult | null): value is GlobResult | null {
  return value === null || "count" in value.metadata
}
function isGrepResult(value: GlobResult | GrepResult | null): value is GrepResult | null {
  return value === null || "matches" in value.metadata
}
function isViewImagePayload(value: RenderToolPayloadMap[RenderToolName]): value is RenderToolPayloadMap["view_image"] {
  return "src" in value && typeof value.src === "string"
    || "source" in value && typeof value.source === "string"
      && "sourceKind" in value && (value.sourceKind === "path" || value.sourceKind === "url")
      && "image" in value && "success" in value && typeof value.success === "boolean"
}

/** Public tool API: direct tool components, no intermediate ToolPresentation/view-model. */
export function renderTool<K extends RenderToolName>(toolName: K, payload: RenderToolPayloadMap[K],
  terminalRequestBuffer?: TerminalRequestBuffer,
  status?: "running" | "completed"): ReactElement {
  switch (toolName) {
    case "ComputerMovePoint":
    case "ComputerLeftClickPoint":
    case "ComputerRightClickPoint":
    case "ComputerDoubleClickPoint":
    case "ComputerScrollPoint":
    case "ComputerTypeTextPoint":
    case "ComputerPressKeyPoint":
    case "ComputerDragPoint":
    case "ComputerMoveElement":
    case "ComputerLeftClickElement":
    case "ComputerRightClickElement":
    case "ComputerDoubleClickElement":
    case "ComputerScrollElement":
    case "ComputerTypeTextElement":
    case "ComputerPressKeyElement":
    case "ComputerDragElement":
    case "ComputerRegisterSession":
    case "ComputerCancelSession":
    case "ComputerScanWindows":
    case "ComputerGetWindow":
    case "ComputerListElements":
      return "success" in payload && typeof payload.success === "boolean"
        ? computerUseTool(toolName) : <span>Invalid Computer Use payload</span>
    case "ComputerScreenshotWindow":
      return "image" in payload && "window" in payload && "success" in payload
        ? computerUseTool(toolName, payload) : <span>Invalid Computer Screenshot payload</span>
    case "view_image": {
      return isViewImagePayload(payload) ? viewImage(payload) : <span>Invalid View Image payload</span>
    }
    case "cancel":
      return isCancelPayload(payload) ? cancelTool(payload) : <span>Invalid Cancel payload</span>
    case "Terminal":
      return isTerminalPayload(payload)
        ? payload.action === "manager" ? terminalManager(payload) : terminal(payload, terminalRequestBuffer)
        : <span>Invalid Terminal payload</span>
    case "TerminalManager":
      return isTerminalPayload(payload) ? terminalManager(payload) : <span>Invalid Terminal Manager payload</span>
    case "TerminalRun":
    case "TerminalWrite":
    case "TerminalKill":
      return isTerminalPayload(payload) ? terminal(payload, terminalRequestBuffer) : <span>Invalid Terminal payload</span>
    case "shell":
    case "Shell":
      return "command" in payload && typeof payload.command === "string"
        ? shell(payload.command,
          "output" in payload && typeof payload.output === "string" ? payload.output : "",
          "seconds" in payload && typeof payload.seconds === "number" ? payload.seconds : undefined,
          "status" in payload && (payload.status === "running" || payload.status === "completed")
            ? payload.status : undefined)
        : <span>Invalid Shell payload</span>
    case "read": {
      const path = "path" in payload ? payload.path : undefined
      const filePath = "filePath" in payload ? payload.filePath : undefined
      return read(path ?? filePath,
        "offset" in payload ? payload.offset : undefined,
        "limit" in payload ? payload.limit : undefined)
    }
    case "write": {
      if (!("path" in payload) || typeof payload.path !== "string")
        return <span>Invalid Write payload</span>
      return write("success" in payload && payload.success === false ? undefined
        : "content" in payload ? payload.content : undefined, payload.path)
    }
    case "edit":
    case "edit_file": {
      if (!("path" in payload) || typeof payload.path !== "string")
        return <span>Invalid Edit payload</span>
      const applied = !("success" in payload && payload.success === false)
      return edit(applied && "oldContent" in payload ? payload.oldContent : undefined,
        applied && "newContent" in payload ? payload.newContent : undefined, payload.path,
        "startLine" in payload ? payload.startLine : undefined,
        "context" in payload ? payload.context : undefined)
    }
    case "glob": {
      if (!("pattern" in payload && "path" in payload && "result" in payload && "success" in payload)
        || !isGlobResult(payload.result)) return <span>Invalid Glob payload</span>
      return glob(payload.pattern, payload.path, payload.result)
    }
    case "grep": {
      if (!("pattern" in payload && "path" in payload && "include" in payload
        && "success" in payload && "result" in payload) || !isGrepResult(payload.result))
        return <span>Invalid Grep payload</span>
      return grep(payload.pattern, payload.path, payload.result)
    }
    case "web":
    case "webfetch": {
      if (!("action" in payload && "target" in payload && "result" in payload && "success" in payload))
        return <span>Invalid Web payload</span>
      return web(payload.action, payload.target, payload.result, status)
    }
    case "todo_write":
    case "todowrite": {
      if (!("todos" in payload && "success" in payload)) return <span>Invalid Todo payload</span>
      return todoWriteTool(payload.todos)
    }
    case "summary":
      return isSummaryPayload(payload) ? summaryTool(payload) : <span>Invalid Summary payload</span>
  }
  return <span>Unsupported tool payload</span>
}

export function ToolRow({ item }: { item: Extract<ChatRenderItem, { type: "tool" }> }) {
  return renderTool(item.name, item.payload)
}
