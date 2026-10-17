import type {
  ChatPageResponse, ChatRenderBufferMutation, ChatRenderBufferChange, ChatRenderItem,
} from "../chat_container/types.js"

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const optionalString = (value: unknown): boolean => value === undefined || typeof value === "string"
const optionalNumber = (value: unknown): boolean => value === undefined || typeof value === "number"
const stringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry: unknown) => typeof entry === "string")
const validId = (value: Record<string, unknown>): boolean => optionalString(value.id)

function isTuiError(value: unknown, depth = 0): boolean {
  if (depth > 16) return false
  return object(value) && typeof value.source === "string" && typeof value.operation === "string"
    && typeof value.type === "string" && typeof value.message === "string"
    && Array.isArray(value.data) && Array.isArray(value.causes)
    && value.causes.every((cause: unknown) => isTuiError(cause, depth + 1))
}

const optionalFailure = (payload: Record<string, unknown>): boolean =>
  optionalString(payload.failureMessage) && (payload.error === undefined || isTuiError(payload.error))

function isToolPayload(name: string, payload: unknown): boolean {
  if (!object(payload)) return false
  if (!optionalFailure(payload)) return false
  const success = typeof payload.success === "boolean"
  if (/^Computer(Move|LeftClick|RightClick|DoubleClick|Scroll|TypeText|PressKey|Drag)(Point|Element)$/.test(name)) {
    return success && typeof payload.window === "string"
      && typeof payload.target === "string" && typeof payload.action === "string"
  }
  switch (name) {
    case "ComputerRegisterSession":
    case "ComputerCancelSession":
      return success && typeof payload.active === "boolean"
    case "ComputerScreenshotWindow":
      return success && typeof payload.window === "string"
        && payload.image_url === undefined && payload.bytes === undefined
        && payload.content_parts === undefined
        && (payload.image === null || (object(payload.image)
          && payload.image.mime === "image/png"
          && Number.isSafeInteger(payload.image.width) && Number(payload.image.width) > 0
          && Number.isSafeInteger(payload.image.height) && Number(payload.image.height) > 0
          && payload.image.image_url === undefined && payload.image.bytes === undefined))
    case "ComputerGetWindow":
      return success && typeof payload.window === "string" && typeof payload.truncated === "boolean"
        && (payload.info === null || (object(payload.info)
          && typeof payload.info.title === "string" && typeof payload.info.className === "string"
          && typeof payload.info.processId === "number" && typeof payload.info.x === "number"
          && typeof payload.info.y === "number" && typeof payload.info.width === "number"
          && typeof payload.info.height === "number" && typeof payload.info.foreground === "boolean"
          && typeof payload.info.minimized === "boolean" && typeof payload.info.maximized === "boolean"))
        && Array.isArray(payload.elements) && payload.elements.every((element: unknown) =>
          object(element) && typeof element.index === "number"
          && typeof element.name === "string" && typeof element.controlType === "number"
          && typeof element.enabled === "boolean" && typeof element.offscreen === "boolean")
    case "ComputerListElements":
      return success && typeof payload.window === "string" && typeof payload.truncated === "boolean"
        && Array.isArray(payload.elements) && payload.elements.every((element: unknown) =>
          object(element) && typeof element.index === "number"
          && typeof element.name === "string" && typeof element.controlType === "number"
          && typeof element.enabled === "boolean" && typeof element.offscreen === "boolean")
    case "ComputerScanWindows":
      return success && Array.isArray(payload.windows) && payload.windows.every((window: unknown) =>
        object(window) && typeof window.window === "string" && typeof window.title === "string"
        && typeof window.processId === "number" && typeof window.foreground === "boolean"
        && typeof window.visible === "boolean")
    case "cancel":
      return payload.status === "running" || payload.status === "completed"
        || (payload.status === "failed" && isTuiError(payload.error))
    case "summary":
      return (payload.status === "running"
        && typeof payload.startedAtMs === "number" && typeof payload.seconds === "number")
        || ((payload.status === "completed" || payload.status === "failed")
          && optionalNumber(payload.seconds))
    case "Terminal": case "TerminalRun": case "TerminalWrite": case "TerminalManager":
    case "TerminalStatus": case "TerminalList": case "TerminalKill":
      return typeof payload.action === "string" && object(payload.arguments)
        && (payload.result === null || object(payload.result)) && success
    case "view_image":
      return typeof payload.source === "string"
        && (payload.sourceKind === "path" || payload.sourceKind === "url")
        && success && (payload.image === null || (object(payload.image)
          && typeof payload.image.asset_id === "string"
          && typeof payload.image.mime_type === "string"
          && typeof payload.image.size_bytes === "number"
          && Number.isSafeInteger(payload.image.size_bytes) && payload.image.size_bytes >= 0))
    case "shell": case "Shell":
      return typeof payload.command === "string" && typeof payload.output === "string"
        && typeof payload.description === "string"
    case "read":
      return typeof payload.filePath === "string" && typeof payload.offset === "number"
        && typeof payload.limit === "number" && typeof payload.output === "string" && success
    case "write":
      return typeof payload.content === "string" && typeof payload.path === "string" && success
    case "edit": case "edit_file":
      return typeof payload.oldContent === "string" && typeof payload.newContent === "string"
        && typeof payload.path === "string" && typeof payload.startLine === "number"
        && typeof payload.context === "number" && typeof payload.failureMessage === "string" && success
    case "glob":
      return typeof payload.pattern === "string" && typeof payload.path === "string" && success
        && (payload.result === null || (object(payload.result)
          && typeof payload.result.title === "string" && typeof payload.result.output === "string"
          && object(payload.result.metadata) && typeof payload.result.metadata.count === "number"
          && typeof payload.result.metadata.truncated === "boolean"))
    case "grep":
      return typeof payload.pattern === "string" && typeof payload.path === "string" && success
        && stringArray(payload.include) && (payload.result === null || (object(payload.result)
          && typeof payload.result.title === "string" && typeof payload.result.output === "string"
          && object(payload.result.metadata) && typeof payload.result.metadata.matches === "number"
          && typeof payload.result.metadata.truncated === "boolean"))
    case "web": case "webfetch":
      if ((payload.action !== "search" && payload.action !== "fetch")
        || typeof payload.target !== "string" || !success) return false
      if (payload.result === null) return true
      if (!object(payload.result)) return false
      if (payload.result.action === "search")
        return typeof payload.result.query === "string"
          && (payload.result.engine === "auto" || payload.result.engine === "bing"
            || payload.result.engine === "google" || payload.result.engine === "duckduckgo")
          && stringArray(payload.result.engines)
          && payload.result.engines.every((engine: string) =>
            engine === "bing" || engine === "google" || engine === "duckduckgo")
          && Array.isArray(payload.result.results)
          && payload.result.results.every((entry: unknown) => object(entry)
            && typeof entry.title === "string" && typeof entry.url === "string"
            && typeof entry.snippet === "string"
            && (entry.engine === "bing" || entry.engine === "google" || entry.engine === "duckduckgo"))
      return payload.result.action === "fetch" && typeof payload.result.url === "string"
        && typeof payload.result.finalUrl === "string"
        && (payload.result.title === null || typeof payload.result.title === "string")
        && typeof payload.result.mime === "string" && typeof payload.result.bytes === "number"
        && (payload.result.format === "markdown" || payload.result.format === "text"
          || payload.result.format === "html") && typeof payload.result.content === "string"
        && Array.isArray(payload.result.links)
        && payload.result.links.every((link: unknown) => object(link)
          && typeof link.text === "string" && typeof link.url === "string")
    case "todo_write": case "todowrite":
      return success && Array.isArray(payload.todos) && payload.todos.every((task: unknown) =>
        object(task) && typeof task.content === "string"
        && (task.status === "pending" || task.status === "in_progress"
          || task.status === "completed" || task.status === "cancelled")
        && (task.priority === "low" || task.priority === "medium" || task.priority === "high"))
    default: return false
  }
}

function isChatRenderItem(value: unknown): value is ChatRenderItem {
  if (!object(value) || !validId(value)) return false
  if (value.type === "user")
    return typeof value.content === "string" && optionalString(value.inputId)
  if (value.type === "reply")
    return typeof value.content === "string"
  if (value.type === "thinking")
    return typeof value.content === "string" && optionalNumber(value.seconds)
  return value.type === "tool" && typeof value.name === "string"
    && isToolPayload(value.name, value.payload)
}

function isChatPageResponse(value: unknown): value is ChatPageResponse {
  return object(value) && Number.isSafeInteger(value.requestId)
    && typeof value.hasMore === "boolean"
    && (value.hasOlder === undefined || typeof value.hasOlder === "boolean")
    && (value.hasNewer === undefined || typeof value.hasNewer === "boolean")
}

const optionalPageResponse = (value: unknown): boolean =>
  value === undefined || isChatPageResponse(value)

function isRenderMutation(value: unknown): value is ChatRenderBufferMutation {
  if (!object(value)) return false
  switch (value.type) {
    case "append": case "prepend":
      return Array.isArray(value.items) && value.items.every(isChatRenderItem)
    case "update": return typeof value.id === "string" && isChatRenderItem(value.item)
    case "trim_start": case "trim_end":
      return Number.isSafeInteger(value.count) && typeof value.count === "number" && value.count >= 0
    case "clear": return true
    default: return false
  }
}

export function isRenderChange(value: unknown): value is ChatRenderBufferChange {
  if (!object(value)) return false
  switch (value.type) {
    case "error_banner":
      return object(value.item) && value.item.type === "error_banner"
        && typeof value.item.summary === "string" && typeof value.item.raw === "string"
        && (value.item.status === "warning" || value.item.status === "waring"
          || value.item.status === "success" || value.item.status === "error")
    case "append": case "prepend":
      return Array.isArray(value.items) && value.items.every(isChatRenderItem)
        && optionalPageResponse(value.response)
    case "update": return typeof value.id === "string" && isChatRenderItem(value.item)
    case "trim_start": case "trim_end":
      return Number.isSafeInteger(value.count) && typeof value.count === "number" && value.count >= 0
    case "clear": return true
    case "batch":
      return Array.isArray(value.mutations) && value.mutations.every(isRenderMutation)
        && (value.direction === undefined || value.direction === "older" || value.direction === "newer")
        && optionalPageResponse(value.response)
    default: return false
  }
}

