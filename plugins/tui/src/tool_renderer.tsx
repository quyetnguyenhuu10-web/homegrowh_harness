/** @jsxImportSource @opentui/solid */

import type { JSX } from "@opentui/solid"
import type { TuiError } from "./error.js"
import { cancelTool, type CancelRenderPayload } from "./tools/cancel/index.js"

import { edit } from "./tools/edit/index.js"
import { glob, type GlobResult } from "./tools/glob/index.js"
import { grep, type GrepResult } from "./tools/grep/index.js"
import { read } from "./tools/read/index.js"
import { shell } from "./tools/shell/index.js"
import { terminal } from "./tools/terminal/index.js"
import type { TerminalRenderPayload } from "./tools/terminal/types.js"
import { summaryTool } from "./tools/summary/index.js"
import { todoWriteTool, type TodoTask } from "./tools/todo_write/index.js"
import { web, type WebAction, type WebResult } from "./tools/web/index.js"
import { write } from "./tools/write/index.js"

type RendererPayloadMap = {
  cancel: CancelRenderPayload
  read: {
    filePath: string
    offset: number
    limit: number
    output: string
    success: boolean
    failureMessage?: string
  }
  shell: {
    command: string
    output: string
    description: string
  }
  write: {
    content: string
    path: string
    success: boolean
    failureMessage?: string
  }
  edit: {
    oldContent: string
    newContent: string
    path: string
    success: boolean
    startLine: number
    context: number
    failureMessage: string
  }
  glob: {
    pattern: string
    path: string
    success: boolean
    result: GlobResult | null
    failureMessage?: string
  }
  grep: {
    pattern: string
    path: string
    include: string[]
    success: boolean
    result: GrepResult | null
    failureMessage?: string
  }
  web: {
    action: WebAction
    target: string
    success: boolean
    result: WebResult | null
    failureMessage?: string
  }
  todo_write: {
    todos: TodoTask[]
    success: boolean
    failureMessage?: string
  }
  summary:
    | { status: "running"; startedAtMs: number; seconds: number }
    | { status: "completed"; seconds?: number }
    | { status: "failed"; seconds?: number }
}

type ToolPayloads = RendererPayloadMap & {
  Shell: RendererPayloadMap["shell"]
  Terminal: TerminalRenderPayload
  TerminalRun: TerminalRenderPayload
  TerminalWrite: TerminalRenderPayload
  TerminalRead: TerminalRenderPayload
  TerminalStatus: TerminalRenderPayload
  TerminalList: TerminalRenderPayload
  TerminalResize: TerminalRenderPayload
  TerminalKill: TerminalRenderPayload
  edit_file: RendererPayloadMap["edit"]
  webfetch: RendererPayloadMap["web"]
  todowrite: RendererPayloadMap["todo_write"]
}

/** A summary is only for rendering; structured errors survive in the payload. */
export type RenderToolPayloadMap = {
  [K in keyof ToolPayloads]: K extends "cancel" ? ToolPayloads[K] : ToolPayloads[K] & { error?: TuiError }
}

export type RenderToolName = keyof RenderToolPayloadMap

function isTerminalPayload(payload: RenderToolPayloadMap[RenderToolName]): payload is TerminalRenderPayload {
  return "action" in payload && "arguments" in payload && "result" in payload && "success" in payload
}

export function renderTool<K extends RenderToolName>(
  toolName: K,
  payload: RenderToolPayloadMap[K],
): JSX.Element {
  switch (toolName) {
    case "cancel":
      return "status" in payload && (payload.status === "running" || payload.status === "completed"
        || (payload.status === "failed" && "error" in payload))
        ? cancelTool(payload as CancelRenderPayload) : <text>Invalid Cancel payload</text>
    case "Terminal":
    case "TerminalRun":
    case "TerminalWrite":
    case "TerminalRead":
    case "TerminalStatus":
    case "TerminalList":
    case "TerminalResize":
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
      const value = payload as RenderToolPayloadMap["read"]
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
      const value = payload as RenderToolPayloadMap["write"]
      return write(value.content, value.path, value.success, value.failureMessage)
    }
    case "edit":
    case "edit_file": {
      const value = payload as RenderToolPayloadMap["edit"]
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
      const value = payload as RenderToolPayloadMap["glob"]
      return glob(
        value.pattern,
        value.path,
        value.success,
        value.result,
        value.failureMessage,
      )
    }
    case "grep": {
      const value = payload as RenderToolPayloadMap["grep"]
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
      const value = payload as RenderToolPayloadMap["web"]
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
      const value = payload as RenderToolPayloadMap["todo_write"]
      return todoWriteTool(value.todos, value.success, value.failureMessage)
    }
    case "summary":
      return summaryTool(payload as RenderToolPayloadMap["summary"])
  }
}
