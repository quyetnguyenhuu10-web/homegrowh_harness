/** @jsxImportSource @opentui/solid */

import type { JSX } from "@opentui/solid"
import { cancelTool } from "./tools/cancel/render_cancel.js"

import { edit } from "./tools/edit/render_edit.js"
import { glob } from "./tools/glob/render_glob.js"
import { grep } from "./tools/grep/render_grep.js"
import { read } from "./tools/read/render_read.js"
import { shell } from "./tools/shell/render_shell.js"
import { terminal } from "./tools/terminal/render_terminal.js"
import { summaryTool } from "./tools/summary/render_summary.js"
import { todoWriteTool } from "./tools/todo_write/render_todo_write.js"
import { web } from "./tools/web/render_web.js"
import { write } from "./tools/write/render_write.js"
import { viewImage } from "./tools/view_image/render_view_image.js"
import { computerUseTool } from "./tools/computer_use/render_computer_use.js"
import type {
  RenderToolName, RenderToolPayloadMap,
} from "./tool_renderer.types.js"
import {
  isComputerActionName, isTerminalPayload, isSummaryPayload, matchesToolPayload,
} from "./tool_renderer/validate_payload.js"

export type { RenderToolName, RenderToolPayloadMap } from "./tool_renderer.types.js"

export function renderTool<K extends RenderToolName>(
  toolName: K,
  payload: RenderToolPayloadMap[K],
): JSX.Element {
  if (isComputerActionName(toolName)) {
    return matchesToolPayload(toolName, payload)
      ? computerUseTool(toolName, payload)
      : <text>Invalid Computer Use payload</text>
  }
  switch (toolName) {
    case "ComputerRegisterSession": return matchesToolPayload("ComputerRegisterSession", payload)
      ? computerUseTool("ComputerRegisterSession", payload) : <text>Invalid Computer Session payload</text>
    case "ComputerCancelSession": return matchesToolPayload("ComputerCancelSession", payload)
      ? computerUseTool("ComputerCancelSession", payload) : <text>Invalid Computer Session payload</text>
    case "ComputerListElements": return matchesToolPayload("ComputerListElements", payload)
      ? computerUseTool("ComputerListElements", payload) : <text>Invalid List Elements payload</text>
    case "ComputerScreenshotWindow": return matchesToolPayload("ComputerScreenshotWindow", payload)
      ? computerUseTool("ComputerScreenshotWindow", payload) : <text>Invalid Screenshot payload</text>
    case "ComputerGetWindow": return matchesToolPayload("ComputerGetWindow", payload)
      ? computerUseTool("ComputerGetWindow", payload) : <text>Invalid Get Window payload</text>
    case "ComputerScanWindows": return matchesToolPayload("ComputerScanWindows", payload)
      ? computerUseTool("ComputerScanWindows", payload) : <text>Invalid Scan Windows payload</text>
    case "view_image":
      return matchesToolPayload("view_image", payload)
        ? viewImage(payload) : <text>Invalid View Image payload</text>
    case "cancel":
      return "status" in payload && (payload.status === "running" || payload.status === "completed"
        || (payload.status === "failed" && "error" in payload))
        ? cancelTool(payload) : <text>Invalid Cancel payload</text>
    case "Terminal":
    case "TerminalRun":
    case "TerminalWrite":
    case "TerminalManager":
    case "TerminalStatus":
    case "TerminalList":
    case "TerminalKill":
      return isTerminalPayload(payload) ? terminal(payload) : <text>Invalid Terminal payload</text>
    case "shell":
    case "Shell": {
      if ("command" in payload && "output" in payload && "description" in payload) {
        return shell(payload.command, payload.output, payload.description)
      }
      return <text>Invalid Shell payload</text>
    }
    case "read": {
      if (!matchesToolPayload("read", payload)) return <text>Invalid Read payload</text>
      const value = payload
      return read(
        value.filePath,
        value.offset,
        value.limit,
        value.output,
        value.success,
        value.failureMessage,
      )
    }
    case "write": {
      if (!matchesToolPayload("write", payload)) return <text>Invalid Write payload</text>
      const value = payload
      return write(value.content, value.path, value.success, value.failureMessage)
    }
    case "edit":
    case "edit_file": {
      if (!matchesToolPayload("edit", payload)) return <text>Invalid Edit payload</text>
      const value = payload
      return edit(
        value.oldContent,
        value.newContent,
        value.path,
        value.success,
        value.startLine,
        value.context,
        value.failureMessage,
      )
    }
    case "glob": {
      if (!matchesToolPayload("glob", payload)) return <text>Invalid Glob payload</text>
      const value = payload
      return glob(
        value.pattern,
        value.path,
        value.success,
        value.result,
        value.failureMessage,
      )
    }
    case "grep": {
      if (!matchesToolPayload("grep", payload)) return <text>Invalid Grep payload</text>
      const value = payload
      return grep(
        value.pattern,
        value.path,
        value.include,
        value.success,
        value.result,
        value.failureMessage,
      )
    }
    case "web":
    case "webfetch": {
      if (!matchesToolPayload("web", payload)) return <text>Invalid Web payload</text>
      const value = payload
      return web(
        value.action,
        value.target,
        value.success,
        value.result,
        value.failureMessage,
      )
    }
    case "todo_write":
    case "todowrite": {
      if (!matchesToolPayload("todo_write", payload)) return <text>Invalid Todo payload</text>
      const value = payload
      return todoWriteTool(value.todos, value.success, value.failureMessage)
    }
    case "summary":
      return isSummaryPayload(payload) ? summaryTool(payload) : <text>Invalid Summary payload</text>
  }
  return <text>Unsupported tool payload</text>
}

