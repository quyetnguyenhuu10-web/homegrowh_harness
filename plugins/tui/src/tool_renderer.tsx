/** @jsxImportSource @opentui/solid */

import type { JSX } from "@opentui/solid"

import { edit } from "./tools/edit/index.js"
import { glob, type GlobResult } from "./tools/glob/index.js"
import { grep, type GrepResult } from "./tools/grep/index.js"
import { read } from "./tools/read/index.js"
import { summaryTool } from "./tools/summary/index.js"
import { todoWriteTool, type TodoTask } from "./tools/todo_write/index.js"
import { web, type WebAction, type WebResult } from "./tools/web/index.js"
import { write } from "./tools/write/index.js"

type RendererPayloadMap = {
  read: {
    filePath: string
    offset: number
    limit: number
    output: string
    success: boolean
    failureMessage?: string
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

export type RenderToolPayloadMap = RendererPayloadMap & {
  edit_file: RendererPayloadMap["edit"]
  webfetch: RendererPayloadMap["web"]
  todowrite: RendererPayloadMap["todo_write"]
}

export type RenderToolName = keyof RenderToolPayloadMap

export function renderTool<K extends RenderToolName>(
  toolName: K,
  payload: RenderToolPayloadMap[K],
): JSX.Element {
  switch (toolName) {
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
