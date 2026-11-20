import type { ChatRenderItem, RenderToolPayloadMap } from "./ui-contract.js"
import type { RuntimeEvent } from "../runtime.js"
import { hostError } from "../error.shared_leaf.js"
import { isJsonObject } from "../lib/json-object.shared_leaf.js"

type HHError = ReturnType<typeof hostError>
export type ProjectionErrors = {
  isError(value: unknown): value is HHError
  normalizeError(value: unknown, context: { source: string; operation: string }): HHError
}

export type RenderEntry = {
  row_position: bigint
  item: ChatRenderItem
}

type ToolCall = {
  id?: unknown
  type?: unknown
  function?: {
    name?: unknown
    arguments?: unknown
  }
}

type ToolResultValue = {
  success: boolean
  value: Record<string, unknown> | null
  failureMessage: string
  error: HHError | null
}

type ComputerResult = { success: boolean; value: unknown; failureMessage: string; error: HHError | null }

/** Unwrap the standard native Tool Runtime envelope. The image tool may also
 * expose the inner result directly via input_text + input_image parts. */
function computerResult(data: Record<string, unknown>, errors: ProjectionErrors): ComputerResult {
  const parsed = parseToolResult(data, errors)
  if (!parsed.success) return parsed
  const native = objectValue(parsed.value)
  const first = Array.isArray(native?.results) ? objectValue(native.results[0]) : null
  if (first === null) return parsed
  if (first.ok === false) {
    const error = toolResultError(first.error, "Computer Use operation failed", errors)
    return { success: false, value: null, failureMessage: error.message, error }
  }
  if (first.ok !== true) {
    const error = toolResultError(null, "Computer Use result has no status", errors)
    return { success: false, value: null, failureMessage: error.message, error }
  }
  return { success: true, value: first.value, failureMessage: "", error: null }
}

function computerTarget(args: Record<string, unknown>): string {
  const target = objectValue(args.target) ?? args
  const point = objectValue(target?.point)
  if (point !== null && typeof point.x === "number" && typeof point.y === "number")
    return `(${point.x}, ${point.y})`
  const element = objectValue(target?.element)
  if (element !== null) {
    const name = stringValue(element.name) || stringValue(element.automation_id)
      || stringValue(element.class_name) || "element"
    const path = Array.isArray(element.path) ? element.path.join("/") : ""
    return path ? `${name} · ${path}` : name
  }
  return "(no target)"
}

function computerActionForTool(name: ComputerActionToolName, args: Record<string, unknown>): string {
  if (name.includes("Move")) return "Move only"
  if (name.includes("LeftClick")) return "Left click"
  if (name.includes("RightClick")) return "Right click"
  if (name.includes("DoubleClick")) return "Double click"
  if (name.includes("Scroll")) return `Scroll ${numberValue(args.delta, 0)}`
  if (name.includes("TypeText")) return `Click + type · ${stringValue(args.text).length} characters`
  if (name.includes("PressKey")) return `Press key ${numberValue(args.virtual_key, 0)}`
  if (name.includes("Drag")) {
    const targetName = name.endsWith("Point") ? "point" : "element"
    return `Drag → ${computerTarget({[targetName]: args.to})}`
  }
  return "Unknown action"
}

function computerWindow(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" && Number.isSafeInteger(value)
    ? String(value) : ""
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return isJsonObject(value) ? value : null
}

function errorWithMessage(value: unknown): value is { message: string } {
  return typeof value === "object" && value !== null && "message" in value && typeof value.message === "string"
}

function stringValue(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback
}

function numberValue(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

function toolResultError(value: unknown, message: string, errors: ProjectionErrors): HHError {
  if (errors.isError(value)) return value
  if (value === null || value === undefined)
    return hostError("parse_tool_result", "protocol_error", message)
  return errors.normalizeError(value, { source: "host_cli", operation: "parse_tool_result" })
}

function rowPosition(event: RuntimeEvent): bigint | null {
  if (event.row_position === undefined) return null
  return BigInt(event.row_position)
}

function itemId(event: RuntimeEvent): string {
  const row = rowPosition(event)
  return row === null
    ? `event-${String(event.sequence)}`
    : `db-row-${row.toString()}`
}

function toolArguments(call: ToolCall): Record<string, unknown> {
  const raw = call.function?.arguments
  if (typeof raw === "string") {
    try {
      return objectValue(JSON.parse(raw)) ?? {}
    } catch {
      return {}
    }
  }
  return objectValue(raw) ?? {}
}

function parseToolResult(data: Record<string, unknown>, errors: ProjectionErrors): ToolResultValue {
  const result = objectValue(data.result)
  // Screenshot observations use a multimodal content array. Only its short
  // input_text metadata is rendered; never place the full image data URL in UI.
  const content = typeof result?.content === "string" ? result.content
    : Array.isArray(result?.content) ? result.content.flatMap((part: unknown) => {
        const value = objectValue(part)
        return value?.type === "input_text" && typeof value.text === "string" ? [value.text] : []
      })[0] : null
  if (content === null || content === undefined) {
    const error = toolResultError(null, "Tool result is missing content", errors)
    return { success: false, value: null, failureMessage: error.message, error }
  }

  let parsed: Record<string, unknown> | null = null
  try {
    parsed = objectValue(JSON.parse(content))
  } catch {
    return {
      success: true,
      value: { output: content },
      failureMessage: "",
      error: null,
    }
  }

  if (parsed === null) {
    return { success: true, value: { output: content }, failureMessage: "", error: null }
  }

  if (parsed.ok === false) {
    const error = objectValue(parsed.error)
    const original = toolResultError(error, "Tool execution failed", errors)
    return {
      success: false,
      value: null,
      failureMessage: original.message,
      error: original,
    }
  }

  if (Array.isArray(parsed.results)) {
    const records = parsed.results.flatMap((entry) => {
      const record = objectValue(entry)
      return record === null ? [] : [record]
    })
    const failed = records.find((entry) => entry.ok === false)
    if (failed !== undefined) {
      const error = objectValue(failed.error)
      const original = toolResultError(error, "Tool execution failed", errors)
      return {
        success: false,
        value: null,
        failureMessage: original.message,
        error: original,
      }
    }
    const first = records.find((entry) => objectValue(entry.value) !== null)
    return {
      success: true,
      value: first === undefined ? parsed : objectValue(first.value),
      failureMessage: "",
      error: null,
    }
  }

  return { success: true, value: parsed, failureMessage: "", error: null }
}

const computerActionToolNames = [
  "ComputerMovePoint", "ComputerLeftClickPoint", "ComputerRightClickPoint",
  "ComputerDoubleClickPoint", "ComputerScrollPoint", "ComputerTypeTextPoint",
  "ComputerPressKeyPoint", "ComputerDragPoint",
  "ComputerMoveElement", "ComputerLeftClickElement", "ComputerRightClickElement",
  "ComputerDoubleClickElement", "ComputerScrollElement", "ComputerTypeTextElement",
  "ComputerPressKeyElement", "ComputerDragElement",
] as const
type ComputerActionToolName = typeof computerActionToolNames[number]
function isComputerActionToolName(name: unknown): name is ComputerActionToolName {
  return typeof name === "string" && (computerActionToolNames as readonly string[]).includes(name)
}
type RestorableToolName = "read" | "write" | "edit_file" | "glob" | "grep" | "web" | "todowrite" | "Shell"
  | "view_image"
  | "ComputerRegisterSession" | "ComputerCancelSession"
  | ComputerActionToolName | "ComputerScreenshotWindow"
  | "ComputerGetWindow" | "ComputerScanWindows" | "ComputerListElements"
  | "Terminal" | "TerminalRun" | "TerminalWrite" | "TerminalManager" | "TerminalStatus" | "TerminalList" | "TerminalKill"

function supportedToolName(value: unknown): RestorableToolName | null {
  if (isComputerActionToolName(value)) return value
  if (
    value === "read"
    || value === "write"
    || value === "edit_file"
    || value === "glob"
    || value === "grep"
    || value === "web"
    || value === "todowrite"
    || value === "Shell"
    || value === "view_image"
    || value === "ComputerRegisterSession"
    || value === "ComputerCancelSession"
    || value === "ComputerScreenshotWindow"
    || value === "ComputerGetWindow"
    || value === "ComputerScanWindows"
    || value === "ComputerListElements"
    || value === "Terminal"
    || value === "TerminalRun"
    || value === "TerminalWrite"
    || value === "TerminalManager"
    || value === "TerminalStatus"
    || value === "TerminalList"
    || value === "TerminalKill"
  ) return value
  return null
}

function callIdFromData(data: Record<string, unknown>): string | null {
  if (typeof data.call_id === "string" && data.call_id.length > 0) return data.call_id
  const call = objectValue(data.tool_call)
  return typeof call?.id === "string" && call.id.length > 0 ? call.id : null
}

function rememberToolCall(
  event: RuntimeEvent,
  calls: Map<string, ToolCall>,
): void {
  if (event.source !== "sessions_v2"
    || (event.type !== "tool_snapshot" && event.type !== "tool_batch_snapshot")) return
  const data = objectValue(event.data)
  if (data === null) return
  const call = objectValue(data.tool_call) as ToolCall | null
  if (call === null) return
  const callId = callIdFromData(data)
  if (callId !== null) calls.set(callId, call)
}

function toolRenderItem(event: RuntimeEvent, call: ToolCall, errors: ProjectionErrors): ChatRenderItem | null {
  const data = objectValue(event.data)
  if (data === null) return null
  const name = supportedToolName(call?.function?.name)
  if (name === null) return null

  const args = toolArguments(call)
  const result = parseToolResult(data, errors)
  const value = result.value
  const errorPayload = result.error === null ? {} : { error: result.error }
  const metadata = objectValue(value?.metadata)
  const output = stringValue(value?.output)
  const id = itemId(event)

  if (isComputerActionToolName(name)) {
    const response = computerResult(data, errors)
    const payload: RenderToolPayloadMap[ComputerActionToolName] = {
        window: computerWindow(args.window),
        target: computerTarget(args),
        action: computerActionForTool(name, args),
        success: response.success,
        ...(response.success ? {} : { failureMessage: response.failureMessage, error: response.error ?? undefined }),
    }
    return { id, type: "tool", name, payload }
  }
  switch (name) {
    case "ComputerRegisterSession":
    case "ComputerCancelSession": {
      const response = computerResult(data, errors)
      const state = objectValue(response.value)
      const expectedActive = name === "ComputerRegisterSession"
      const valid = response.success && state?.active === expectedActive
      const payload: RenderToolPayloadMap["ComputerRegisterSession"] = {
        active: valid ? expectedActive : false,
        success: valid,
        ...(!valid ? { failureMessage: response.success
          ? "Computer Use session returned inconsistent state" : response.failureMessage } : {}),
        ...(response.error !== null ? { error: response.error } : {}),
      }
      return { id, type: "tool", name, payload }
    }
    case "ComputerListElements": {
      const response = computerResult(data, errors)
      const resultValue = objectValue(response.value)
      const entries = Array.isArray(resultValue?.elements) ? resultValue.elements : []
      const elements = entries.flatMap(entry => {
        const item = objectValue(entry)
        const reference = objectValue(item?.reference)
        if (!item) return []
        return [{ index: numberValue(item.index, 0), name: stringValue(reference?.name),
          controlType: numberValue(reference?.control_type, 0),
          enabled: item.enabled === true, offscreen: item.offscreen === true }]
      })
      const payload: RenderToolPayloadMap["ComputerListElements"] = {
        window: computerWindow(args.window), elements, truncated: resultValue?.truncated === true,
        success: response.success,
        ...(response.success ? {} : { failureMessage: response.failureMessage, error: response.error ?? undefined }),
      }
      return { id, type: "tool", name, payload }
    }
    case "ComputerScreenshotWindow": {
      const response = computerResult(data, errors)
      const image = objectValue(response.value)
      const mime = stringValue(image?.mime)
      const width = numberValue(image?.width, -1)
      const height = numberValue(image?.height, -1)
      const valid = response.success && mime === "image/png"
        && Number.isSafeInteger(width) && width > 0
        && Number.isSafeInteger(height) && height > 0
      const payload: RenderToolPayloadMap["ComputerScreenshotWindow"] = {
        window: computerWindow(args.window),
        image: valid ? { mime, width, height } : null,
        success: valid,
        ...(!valid ? { failureMessage: response.success ? "Screenshot returned no valid PNG metadata" : response.failureMessage } : {}),
        ...(response.error !== null ? { error: response.error } : {}),
      }
      return { id, type: "tool", name, payload }
    }
    case "ComputerGetWindow": {
      const response = computerResult(data, errors)
      const resultValue = objectValue(response.value)
      const elements = Array.isArray(resultValue?.elements) ? resultValue.elements.flatMap((entry) => {
        const element = objectValue(entry)
        const ref = objectValue(element?.reference)
        if (element === null) return []
        return [{
          index: numberValue(element.index, 0), name: stringValue(ref?.name),
          controlType: numberValue(ref?.control_type, 0), enabled: element.enabled === true,
          offscreen: element.offscreen === true,
        }]
      }) : []
      const info = response.success && resultValue !== null ? {
        title: stringValue(resultValue.title), processId: numberValue(resultValue.process_id, 0),
        className: stringValue(resultValue.class_name), x: numberValue(resultValue.x, 0),
        y: numberValue(resultValue.y, 0), width: numberValue(resultValue.width, 0),
        height: numberValue(resultValue.height, 0), foreground: resultValue.foreground === true,
        minimized: resultValue.minimized === true, maximized: resultValue.maximized === true,
      } : null
      const payload: RenderToolPayloadMap["ComputerGetWindow"] = {
        window: computerWindow(args.window), info, elements, truncated: resultValue?.truncated === true,
        success: response.success,
        ...(response.success ? {} : { failureMessage: response.failureMessage, error: response.error ?? undefined }),
      }
      return { id, type: "tool", name, payload }
    }
    case "ComputerScanWindows": {
      const response = computerResult(data, errors)
      const list = Array.isArray(response.value) ? response.value : []
      const windows = list.flatMap((entry) => {
        const window = objectValue(entry)
        if (window === null) return []
        return [{ window: computerWindow(window.window), title: stringValue(window.title),
          processId: numberValue(window.process_id, 0),
          foreground: window.foreground === true, visible: window.visible === true }]
      })
      const payload: RenderToolPayloadMap["ComputerScanWindows"] = {
        windows, success: response.success,
        ...(response.success ? {} : { failureMessage: response.failureMessage, error: response.error ?? undefined }),
      }
      return { id, type: "tool", name, payload }
    }
    case "view_image": {
      const image = value?.kind === "image_asset"
        && typeof value.asset_id === "string" && typeof value.mime_type === "string"
        && typeof value.size_bytes === "number" && Number.isSafeInteger(value.size_bytes)
        && value.size_bytes >= 0
        ? { asset_id: value.asset_id, mime_type: value.mime_type, size_bytes: value.size_bytes }
        : null
      const payload: RenderToolPayloadMap["view_image"] = {
        source: stringValue(args.path ?? args.url),
        sourceKind: typeof args.path === "string" ? "path" : "url",
        image,
        success: result.success && image !== null,
        ...(!result.success || image === null ? {
          failureMessage: result.success ? "Image tool returned no valid image metadata" : result.failureMessage,
        } : {}),
        ...errorPayload,
      }
      return { id, type: "tool", name, payload }
    }
    case "Terminal": {
      // Preserve the original model call and native result without embedding
      // action-specific presentation policy in Host. The TUI owns those views.
      const payload: RenderToolPayloadMap["Terminal"] = {
        action: stringValue(args.action),
        arguments: args,
        result: value,
        success: result.success,
        ...(result.success ? {} : { failureMessage: result.failureMessage }),
        ...errorPayload,
      }
      return { id, type: "tool", name, payload }
    }
    case "TerminalRun":
    case "TerminalWrite":
    case "TerminalManager":
    case "TerminalStatus":
    case "TerminalList":
    case "TerminalKill": {
      const action = name.slice("Terminal".length).toLowerCase()
      const payload: RenderToolPayloadMap["TerminalRun"] = {
        action,
        arguments: args,
        result: value,
        success: result.success,
        ...(result.success ? {} : { failureMessage: result.failureMessage }),
        ...errorPayload,
      }
      return { id, type: "tool", name, payload }
    }
    case "Shell": {
      // The persisted event has the display-only ANSI output; the model-facing
      // projection deliberately omits it. Keep the original command/description
      // from the correlated tool_snapshot rather than reconstructing them.
      const ansiOutput = stringValue(value?.ansiOutput)
      const payload: RenderToolPayloadMap["Shell"] = {
        command: stringValue(args.command),
        description: stringValue(args.description),
        output: result.success
          ? (ansiOutput.length > 0 ? ansiOutput : output)
          : result.failureMessage,
        ...errorPayload,
      }
      return { id, type: "tool", name, payload }
    }
    case "read": {
      const reads = Array.isArray(args.reads) ? args.reads.flatMap(entry => {
        const item = objectValue(entry)
        return item !== null && typeof item.filePath === "string"
          ? [{ filePath: item.filePath, offset: numberValue(item.offset, 1),
            limit: numberValue(item.limit, 2000) }] : []
      }) : []
      const payload: RenderToolPayloadMap["read"] = {
        filePath: stringValue(args.filePath),
        offset: numberValue(args.offset, 1),
        limit: numberValue(args.limit, 2000),
        ...(reads.length > 0 ? { reads } : {}),
        output,
        success: result.success,
        ...(result.success ? {} : { failureMessage: result.failureMessage }),
        ...errorPayload,
      }
      return { id, type: "tool", name, payload }
    }
    case "write": {
      const payload: RenderToolPayloadMap["write"] = {
        content: stringValue(args.content),
        path: stringValue(args.filePath),
        success: result.success,
        ...(result.success ? {} : { failureMessage: result.failureMessage }),
        ...errorPayload,
      }
      return { id, type: "tool", name, payload }
    }
    case "edit_file": {
      const payload: RenderToolPayloadMap["edit_file"] = {
        oldContent: stringValue(args.old_content),
        newContent: stringValue(args.new_content),
        path: stringValue(args.path),
        success: result.success,
        startLine: numberValue(metadata?.start_line, 1),
        context: numberValue(metadata?.context, 3),
        failureMessage: result.failureMessage,
        ...errorPayload,
      }
      return { id, type: "tool", name, payload }
    }
    case "glob": {
      const count = numberValue(metadata?.count, 0)
      const truncated = metadata?.truncated === true
      const payload: RenderToolPayloadMap["glob"] = {
        pattern: stringValue(args.pattern),
        path: stringValue(args.path),
        success: result.success,
        result: result.success
          ? {
              title: stringValue(value?.title),
              metadata: { count, truncated },
              output,
            }
          : null,
        ...(result.success ? {} : { failureMessage: result.failureMessage }),
        ...errorPayload,
      }
      return { id, type: "tool", name, payload }
    }
    case "grep": {
      const matches = numberValue(metadata?.matches, 0)
      const truncated = metadata?.truncated === true
      const include = typeof args.include === "string" && args.include.length > 0
        ? [args.include]
        : []
      const payload: RenderToolPayloadMap["grep"] = {
        pattern: stringValue(args.pattern),
        path: stringValue(args.path),
        include,
        success: result.success,
        result: result.success
          ? {
              title: stringValue(value?.title),
              metadata: { matches, truncated },
              output,
            }
          : null,
        ...(result.success ? {} : { failureMessage: result.failureMessage }),
        ...errorPayload,
      }
      return { id, type: "tool", name, payload }
    }
    case "web": {
      const action = args.action === "fetch" ? "fetch" : "search"
      const target = action === "search"
        ? stringValue(args.query)
        : stringValue(args.url)

      let webResult: RenderToolPayloadMap["web"]["result"] = null
      if (result.success && value !== null) {
        const direct = value.action === action ? value : null
        let resolved = direct
        if (resolved === null && typeof value.content === "string") {
          try {
            const parsed = objectValue(JSON.parse(value.content))
            if (parsed?.action === action) resolved = parsed
          } catch {
            resolved = null
          }
        }

        if (resolved !== null && action === "search") {
          const engines = Array.isArray(resolved.engines)
            ? resolved.engines.filter((entry): entry is "duckduckgo" | "bing" | "google" =>
                entry === "duckduckgo" || entry === "bing" || entry === "google")
            : []
          const searchResults = Array.isArray(resolved.results)
            ? resolved.results.flatMap((entry) => {
                const item = objectValue(entry)
                if (item === null) return []
                const engine = item.engine
                if (engine !== "duckduckgo" && engine !== "bing" && engine !== "google") return []
                const concreteEngine: "duckduckgo" | "bing" | "google" = engine
                return [{
                  title: stringValue(item.title),
                  url: stringValue(item.url),
                  snippet: stringValue(item.snippet),
                  engine: concreteEngine,
                }]
              })
            : []
          const engine = resolved.engine === "duckduckgo"
            || resolved.engine === "bing"
            || resolved.engine === "google"
            || resolved.engine === "auto"
            ? resolved.engine
            : "auto"
          webResult = {
            action: "search",
            query: stringValue(resolved.query, target),
            engine,
            engines,
            results: searchResults,
          }
        } else if (resolved !== null && action === "fetch") {
          const format = resolved.format === "text" || resolved.format === "html"
            ? resolved.format
            : "markdown"
          const links = Array.isArray(resolved.links)
            ? resolved.links.flatMap((entry) => {
                const item = objectValue(entry)
                return item === null ? [] : [{
                  text: stringValue(item.text),
                  url: stringValue(item.url),
                }]
              })
            : []
          webResult = {
            action: "fetch",
            url: stringValue(resolved.url, target),
            finalUrl: stringValue(resolved.finalUrl, target),
            title: typeof resolved.title === "string" ? resolved.title : null,
            mime: stringValue(resolved.mime),
            bytes: numberValue(resolved.bytes, 0),
            format,
            content: stringValue(resolved.content),
            links,
          }
        }
      }

      const payload: RenderToolPayloadMap["web"] = {
        action,
        target,
        success: result.success,
        result: webResult,
        ...(result.success ? {} : { failureMessage: result.failureMessage }),
        ...errorPayload,
      }
      return { id, type: "tool", name, payload }
    }
    case "todowrite": {
      const source = Array.isArray(metadata?.todos)
        ? metadata.todos
        : Array.isArray(args.todos) ? args.todos : []
      const todos = source.flatMap((entry): RenderToolPayloadMap["todowrite"]["todos"] => {
        const todo = objectValue(entry)
        if (
          todo === null
          || typeof todo.content !== "string"
          || (todo.status !== "pending" && todo.status !== "in_progress" && todo.status !== "completed" && todo.status !== "cancelled")
          || (todo.priority !== "high" && todo.priority !== "medium" && todo.priority !== "low")
        ) return []
        return [{
          content: todo.content,
          status: todo.status,
          priority: todo.priority,
        }]
      })
      const payload: RenderToolPayloadMap["todowrite"] = {
        todos,
        success: result.success,
        ...(result.success ? {} : { failureMessage: result.failureMessage }),
        ...errorPayload,
      }
      return { id, type: "tool", name, payload }
    }
  }
  return null
}

export function renderItemFromDatabaseEvent(
  errors: ProjectionErrors,
  event: RuntimeEvent,
  toolCalls: Map<string, ToolCall> = new Map(),
  includeStreamId = false,
): ChatRenderItem | null {
  const data = objectValue(event.data)
  if (data === null) return null

  if (event.source === "sessions_v2" && (event.type === "cancel_started"
    || event.type === "cancel_finished" || event.type === "cancel_failed")
    || event.source === "host_cli" && event.type === "host_failure" && data.operation === "cancel") {
    if (event.type === "cancel_started") {
      return { id: itemId(event), type: "tool", name: "cancel", payload: { status: "running" } }
    }
    if (event.type === "cancel_finished") {
      return { id: itemId(event), type: "tool", name: "cancel", payload: { status: "completed" } }
    }
    const original = data.error
    if (errors.isError(original)) {
      return { id: itemId(event), type: "tool", name: "cancel", payload: { status: "failed", error: original } }
    }
    if (errorWithMessage(original)) {
      const error = errors.normalizeError(original, { source: "host_cli", operation: "render_cancel" })
      return { id: itemId(event), type: "tool", name: "cancel", payload: { status: "failed", error } }
    }
    return null
  }

  rememberToolCall(event, toolCalls)

  if (event.type === "user_message" && typeof data.content === "string") {
    return {
      id: itemId(event), type: "user", content: data.content,
      ...(typeof data.input_id === "string" && data.input_id.length > 0
        ? { inputId: data.input_id } : {}),
    }
  }
  // These events are durable timing metadata, not independent UI rows. Show
  // Thinking only after the cumulative reasoning_snapshot has been persisted.
  if (event.source === "provider" && (event.type === "reasoning_started" || event.type === "reasoning_stopped")) {
    return null
  }
  if (event.type === "reasoning_snapshot" && typeof data.reasoning === "string") {
    const seconds = data.seconds
    return {
      id: itemId(event),
      type: "thinking",
      content: data.reasoning,
      ...(includeStreamId && event.references.find(ref => ref.type === "stream_id")?.value
        ? { streamId: event.references.find(ref => ref.type === "stream_id")!.value } : {}),
      ...(typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds >= 0
        ? { seconds }
        : {}),
    }
  }
  if (event.type === "content_snapshot" && typeof data.content === "string") {
    // Preserve the provider snapshot in DB, but do not create an empty reply
    // row: a whitespace-only content chunk otherwise adds vertical spacing
    // between the user message and the first tool result.
    if (data.content.trim().length === 0) return null
    return { id: itemId(event), type: "reply", content: data.content,
      ...(includeStreamId && event.references.find(ref => ref.type === "stream_id")?.value
        ? { streamId: event.references.find(ref => ref.type === "stream_id")!.value } : {}) }
  }
  if (
    event.source === "provider"
    && event.type === "started"
    && data.phase === "summary"
  ) {
    const start = data.started_at_ms
    const emittedAt = Number(event.timestamp_ms)
    const startedAtMs = typeof start === "number" && Number.isSafeInteger(start)
      && start >= 0 && start <= emittedAt ? start : emittedAt
    return {
      id: itemId(event), type: "tool", name: "summary",
      payload: {
        status: "running",
        startedAtMs,
        seconds: Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)),
      },
    }
  }
  if (
    event.source === "provider"
    && event.type === "summary_snapshot"
    && data.phase === "summary"
  ) {
    const nativeDuration = data.duration_ms
    const seconds = typeof nativeDuration === "number" && Number.isSafeInteger(nativeDuration)
      && nativeDuration >= 0 ? Math.floor(nativeDuration / 1000) : data.seconds
    return {
      id: itemId(event), type: "tool", name: "summary",
      payload: {
        status: "completed",
        ...(typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds >= 0 ? { seconds } : {}),
      },
    }
  }
  if (event.type === "tool_result" || event.type === "tool_batch_result") {
    const callId = callIdFromData(data)
    const call = callId === null ? undefined : toolCalls.get(callId)
    return call === undefined ? null : toolRenderItem(event, call, errors)
  }
  return null
}

export function renderEntries(
  errors: ProjectionErrors,
  events: readonly RuntimeEvent[],
  includeToolCallId = false,
): { entries: RenderEntry[]; unresolvedCallIds: Set<string> } {
  const toolCalls = new Map<string, ToolCall>()
  const unresolvedCallIds = new Set<string>()
  const summaryStarts = new Map<string, { index: number; startedAtMs: number }>()
  const summarySnapshots = new Set<string>()
  const cancelStarts = new Map<string, number>()
  const entries: RenderEntry[] = []
  for (const event of events) {
    const row = rowPosition(event)
    const data = objectValue(event.data)
    rememberToolCall(event, toolCalls)
    const item = renderItemFromDatabaseEvent(errors, event, toolCalls, includeToolCallId)
    if (item?.type === "tool" && item.name === "cancel" && event.source === "sessions_v2") {
      const commandId = data?.command_id
      if (typeof commandId === "number" || typeof commandId === "bigint") {
        const key = `cancel:${String(commandId)}`
        if (item.payload.status === "running") cancelStarts.set(key, entries.length)
        else {
          const index = cancelStarts.get(key)
          cancelStarts.delete(key)
          if (index !== undefined) {
            const started = entries[index]
            entries[index] = { row_position: started.row_position, item: { ...item, id: started.item.id } }
            continue
          }
          // A terminal event may be on a different raw page than its start.
          // Re-read database context rather than keeping correlation in RAM.
          unresolvedCallIds.add(key)
        }
      }
    }
    const streamId = event.references.find((reference) => reference.type === "stream_id")?.value
    const isSummaryFinish = event.source === "provider" && event.type === "finished"
      && data?.phase === "summary"
    // A transport-level finished event without a summary snapshot can still be
    // followed by a compaction validation failure (e.g. an empty summary).
    if (isSummaryFinish && streamId !== undefined && summarySnapshots.has(streamId)) {
      summaryStarts.delete(streamId)
      summarySnapshots.delete(streamId)
    }

    const isSummaryFailure = event.source === "provider" && event.type === "failed"
      && data?.phase === "summary"
    const isSessionFailure = event.source === "sessions_v2"
      && (event.type === "request_failed" || event.type === "failed")
    if (isSummaryFailure || isSessionFailure) {
      for (const [id, { index, startedAtMs }] of summaryStarts) {
        if (isSummaryFailure && id !== streamId) continue
        const started = entries[index]
        if (started?.item.type !== "tool" || started.item.name !== "summary") continue
        const seconds = Math.max(0, Math.floor((Number(event.timestamp_ms) - startedAtMs) / 1000))
        entries[index] = {
          row_position: started.row_position,
          item: {
            id: started.item.id, type: "tool", name: "summary",
            payload: { status: "failed", ...(seconds === undefined ? {} : { seconds }) },
          },
        }
        summaryStarts.delete(id)
      }
    }
    if (item?.type === "tool" && item.name === "summary" && streamId !== undefined) {
      if (item.payload.status === "running") {
        summaryStarts.set(streamId, { index: entries.length, startedAtMs: item.payload.startedAtMs })
      } else {
        summarySnapshots.add(streamId)
        const entry = summaryStarts.get(streamId)
        if (entry !== undefined) {
          const index = entry.index
          const started = entries[index]
          const startedAt = started.item.type === "tool" && started.item.name === "summary"
            && started.item.payload.status === "running" ? started.item.payload.startedAtMs : null
          const finishedAt = Number(event.timestamp_ms)
          const seconds = item.payload.seconds ?? (startedAt !== null && finishedAt >= startedAt
            ? Math.floor((finishedAt - startedAt) / 1000) : undefined)
          entries[index] = {
            row_position: started.row_position,
            item: {
              id: started.item.id,
              type: "tool",
              name: "summary",
              payload: { status: "completed", ...(seconds === undefined ? {} : { seconds }) },
            },
          }
          continue
        }
      }
    }
    if (
      event.type === "tool_result"
      && item === null
      && data !== null
    ) {
      const callId = callIdFromData(data)
      if (callId !== null && !toolCalls.has(callId)) unresolvedCallIds.add(callId)
    }
    if (row !== null && item !== null) {
      const correlatedItem = includeToolCallId && event.type === "tool_result"
        && item.type === "tool" && data !== null
        ? { ...item, ...(callIdFromData(data) === null ? {}
          : { callId: callIdFromData(data)! }) } : item
      entries.push({ row_position: row, item: correlatedItem })
    }
  }
  return { entries, unresolvedCallIds }
}

export function firstRow(events: readonly RuntimeEvent[]): bigint | null {
  for (const event of events) {
    const row = rowPosition(event)
    if (row !== null) return row
  }
  return null
}

export function lastRow(events: readonly RuntimeEvent[]): bigint | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const row = rowPosition(events[index])
    if (row !== null) return row
  }
  return null
}

