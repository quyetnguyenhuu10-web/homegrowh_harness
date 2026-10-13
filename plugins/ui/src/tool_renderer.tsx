import type { ReactElement } from "react"
import type { ChatRenderItem } from "./chat_container/types.js"
import { cancelTool } from "./tools/cancel/index.js"
import { read } from "./tools/read/index.js"
import { write } from "./tools/write/index.js"
import { edit } from "./tools/edit/index.js"
import { shell } from "./tools/shell/index.js"
import { glob, type GlobResult } from "./tools/glob/index.js"
import { grep, type GrepResult } from "./tools/grep/index.js"
import { web, type WebAction, type WebResult } from "./tools/web/index.js"
import { todoWriteTool, type TodoTask } from "./tools/todo_write/index.js"
import { summaryTool } from "./tools/summary/index.js"
import { terminal } from "./tools/terminal/index.js"
import type { TerminalRenderPayload } from "./tools/terminal/types.js"
import type { CancelRenderPayload } from "./chat_container/types.js"

/** Same discriminated tool-name → payload contract as plugins/tui/src/tool_renderer.tsx. */
type RendererPayloadMap = {
  cancel: CancelRenderPayload
  read: { filePath: string; offset: number; limit: number; output: string; success: boolean; failureMessage?: string }
  shell: { command: string; output: string; description: string }
  write: { content: string; path: string; success: boolean; failureMessage?: string }
  edit: { oldContent: string; newContent: string; path: string; success: boolean; startLine: number; context: number; failureMessage: string }
  glob: { pattern: string; path: string; success: boolean; result: GlobResult | null; failureMessage?: string }
  grep: { pattern: string; path: string; include: string[]; success: boolean; result: GrepResult | null; failureMessage?: string }
  web: { action: WebAction; target: string; success: boolean; result: WebResult | null; failureMessage?: string }
  todo_write: { todos: TodoTask[]; success: boolean; failureMessage?: string }
  summary: { status: "running"; startedAtMs: number; seconds: number } | { status: "completed" | "failed"; seconds?: number }
}
export type RenderToolPayloadMap = RendererPayloadMap & {
  Shell: RendererPayloadMap["shell"]
  Terminal: TerminalRenderPayload
  TerminalRun: TerminalRenderPayload
  TerminalWrite: TerminalRenderPayload
  TerminalRead: TerminalRenderPayload
  TerminalStatus: TerminalRenderPayload
  TerminalResize: TerminalRenderPayload
  TerminalKill: TerminalRenderPayload
  edit_file: RendererPayloadMap["edit"]
  webfetch: RendererPayloadMap["web"]
  todowrite: RendererPayloadMap["todo_write"]
}
export type RenderToolName = keyof RenderToolPayloadMap

function isTerminalPayload(value: RenderToolPayloadMap[RenderToolName]): value is TerminalRenderPayload {
  return "action" in value && "arguments" in value && "result" in value && "success" in value
}

/** Public tool API: direct tool components, no intermediate ToolPresentation/view-model. */
export function renderTool<K extends RenderToolName>(toolName: K, payload: RenderToolPayloadMap[K]): ReactElement {
  switch (toolName) {
    case "cancel":
      return "status" in payload && (payload.status === "running" || payload.status === "completed" ||
        (payload.status === "failed" && "error" in payload))
        ? cancelTool(payload as CancelRenderPayload) : <span>Invalid Cancel payload</span>
    case "Terminal":
    case "TerminalRun":
    case "TerminalWrite":
    case "TerminalRead":
    case "TerminalStatus":
    case "TerminalResize":
    case "TerminalKill":
      return isTerminalPayload(payload) ? terminal(payload) : <span>Invalid Terminal payload</span>
    case "shell":
    case "Shell":
      return "command" in payload && "output" in payload && "description" in payload
        ? shell(payload.command, payload.output, payload.description) : <span>Invalid Shell payload</span>
    case "read": {
      const p = payload as RendererPayloadMap["read"]
      return read(p.filePath, p.offset, p.limit, p.output, p.success, p.failureMessage)
    }
    case "write": {
      const p = payload as RendererPayloadMap["write"]
      return write(p.content, p.path, p.success, p.failureMessage)
    }
    case "edit":
    case "edit_file": {
      const p = payload as RendererPayloadMap["edit"]
      return edit(p.oldContent, p.newContent, p.path, p.success, p.startLine, p.context, p.failureMessage)
    }
    case "glob": {
      const p = payload as RendererPayloadMap["glob"]
      return glob(p.pattern, p.path, p.success, p.result, p.failureMessage)
    }
    case "grep": {
      const p = payload as RendererPayloadMap["grep"]
      return grep(p.pattern, p.path, p.include, p.success, p.result, p.failureMessage)
    }
    case "web":
    case "webfetch": {
      const p = payload as RendererPayloadMap["web"]
      return web(p.action, p.target, p.success, p.result, p.failureMessage)
    }
    case "todo_write":
    case "todowrite": {
      const p = payload as RendererPayloadMap["todo_write"]
      return todoWriteTool(p.todos, p.success, p.failureMessage)
    }
    case "summary":
      return summaryTool(payload as RendererPayloadMap["summary"])
  }
}

export function ToolRow({ item }: { item: Extract<ChatRenderItem, { type: "tool" }> }) {
  return renderTool(item.name, item.payload)
}
