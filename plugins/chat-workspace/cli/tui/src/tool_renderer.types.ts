import type { TuiError } from "./error.contract.js";
import type { CancelRenderPayload } from "./tools/cancel/types.js"
import type { GlobResult } from "./tools/glob/types.js"
import type { GrepResult } from "./tools/grep/types.js"
import type { TerminalRenderPayload } from "./tools/terminal/types.js"
import type { TodoTask } from "./tools/todo_write/types.js"
import type { WebAction, WebResult } from "./tools/web/types.js"
import type { ViewImageRenderPayload } from "./tools/view_image/types.js"
import type {
  ComputerUsePayload, ComputerScreenshotPayload, ComputerGetWindowPayload,
  ComputerListElementsPayload, ComputerScanWindowsPayload, ComputerSessionPayload,
} from "./tools/computer_use/types.js"

type RendererPayloadMap = {
  cancel: CancelRenderPayload
  read: {
    filePath: string
    offset: number
    limit: number
    output: string
    success: boolean
    failureMessage?: string
    error?: TuiError
  }
  shell: {
    command: string
    output: string
    description: string
    error?: TuiError
  }
  write: {
    content: string
    path: string
    success: boolean
    failureMessage?: string
    error?: TuiError
  }
  edit: {
    oldContent: string
    newContent: string
    path: string
    success: boolean
    startLine: number
    context: number
    failureMessage: string
    error?: TuiError
  }
  glob: {
    pattern: string
    path: string
    success: boolean
    result: GlobResult | null
    failureMessage?: string
    error?: TuiError
  }
  grep: {
    pattern: string
    path: string
    include: string[]
    success: boolean
    result: GrepResult | null
    failureMessage?: string
    error?: TuiError
  }
  web: {
    action: WebAction
    target: string
    success: boolean
    result: WebResult | null
    failureMessage?: string
    error?: TuiError
  }
  todo_write: {
    todos: TodoTask[]
    success: boolean
    failureMessage?: string
    error?: TuiError
  }
  summary:
    | { status: "running"; startedAtMs: number; seconds: number }
    | { status: "completed"; seconds?: number }
    | { status: "failed"; seconds?: number }
}

/** Display text and the original structured error have separate fields. */
export type ComputerActionToolName =
  | "ComputerMovePoint" | "ComputerLeftClickPoint" | "ComputerRightClickPoint"
  | "ComputerDoubleClickPoint" | "ComputerScrollPoint" | "ComputerTypeTextPoint"
  | "ComputerPressKeyPoint" | "ComputerDragPoint"
  | "ComputerMoveElement" | "ComputerLeftClickElement" | "ComputerRightClickElement"
  | "ComputerDoubleClickElement" | "ComputerScrollElement" | "ComputerTypeTextElement"
  | "ComputerPressKeyElement" | "ComputerDragElement"
export type RenderToolPayloadMap = RendererPayloadMap & Record<ComputerActionToolName, ComputerUsePayload> & {
  ComputerRegisterSession: ComputerSessionPayload
  ComputerCancelSession: ComputerSessionPayload
  ComputerListElements: ComputerListElementsPayload
  ComputerScreenshotWindow: ComputerScreenshotPayload
  ComputerGetWindow: ComputerGetWindowPayload
  ComputerScanWindows: ComputerScanWindowsPayload
  Shell: RendererPayloadMap["shell"]
  view_image: ViewImageRenderPayload
  Terminal: TerminalRenderPayload
  TerminalRun: TerminalRenderPayload
  TerminalWrite: TerminalRenderPayload
  TerminalManager: TerminalRenderPayload
  TerminalStatus: TerminalRenderPayload
  TerminalList: TerminalRenderPayload
  TerminalKill: TerminalRenderPayload
  edit_file: RendererPayloadMap["edit"]
  webfetch: RendererPayloadMap["web"]
  todowrite: RendererPayloadMap["todo_write"]
}

export type RenderToolName = keyof RenderToolPayloadMap

