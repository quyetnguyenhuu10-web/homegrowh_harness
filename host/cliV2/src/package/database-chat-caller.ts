import type {
  ChatPageRequest,
  ChatRenderBufferMutation,
  ChatRenderItem,
  ChatRequestBuffer,
  MutableChatRenderBuffer,
  RenderToolPayloadMap,
} from "../../../../plugins/tui/src/index.js"
import type { DatabaseApi } from "../lib/database-api.js"
import type { RuntimeEvent } from "../runtime.js"
import { is_hh_error, normalize_error, type HHError } from "@hh/plugin-loader"
import { hostError } from "../error.js"

type DatabaseLocation = {
  directory: string
  file: string
}

type RenderEntry = {
  row_position: bigint
  item: ChatRenderItem
}

export type DatabaseChatCaller = {
  requestBuffer: ChatRequestBuffer
  restoreLatest(): Promise<void>
  refreshLatest(): Promise<void>
  refreshAfterAppend(rowPosition: bigint): Promise<void>
}

export type DatabaseChatCallerOptions = {
  pageSize?: number
  maxPages?: number
  databaseReadLimit?: number
  onError?: (error: unknown) => void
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

function objectValue(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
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

function toolResultError(value: unknown, message: string): HHError {
  if (is_hh_error(value)) return value
  if (value === null || value === undefined)
    return hostError("parse_tool_result", "protocol_error", message)
  return normalize_error(value, { source: "host_cli", operation: "parse_tool_result" })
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

function parseToolResult(data: Record<string, unknown>): ToolResultValue {
  const result = objectValue(data.result)
  if (result === null || typeof result.content !== "string") {
    const error = toolResultError(null, "Tool result is missing content")
    return { success: false, value: null, failureMessage: error.message, error }
  }

  let parsed: Record<string, unknown> | null = null
  try {
    parsed = objectValue(JSON.parse(result.content))
  } catch {
    return {
      success: true,
      value: { output: result.content },
      failureMessage: "",
      error: null,
    }
  }

  if (parsed === null) {
    return { success: true, value: { output: result.content }, failureMessage: "", error: null }
  }

  if (parsed.ok === false) {
    const error = objectValue(parsed.error)
    const original = toolResultError(error, "Tool execution failed")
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
      const original = toolResultError(error, "Tool execution failed")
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

type RestorableToolName = "read" | "write" | "edit_file" | "glob" | "grep" | "web" | "todowrite" | "Shell"
  | "Terminal" | "TerminalRun" | "TerminalWrite" | "TerminalRead" | "TerminalStatus" | "TerminalList" | "TerminalResize" | "TerminalKill"

function supportedToolName(value: unknown): RestorableToolName | null {
  if (
    value === "read"
    || value === "write"
    || value === "edit_file"
    || value === "glob"
    || value === "grep"
    || value === "web"
    || value === "todowrite"
    || value === "Shell"
    || value === "Terminal"
    || value === "TerminalRun"
    || value === "TerminalWrite"
    || value === "TerminalRead"
    || value === "TerminalStatus"
    || value === "TerminalList"
    || value === "TerminalResize"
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
  if (event.source !== "sessions_v2" || event.type !== "tool_snapshot") return
  const data = objectValue(event.data)
  if (data === null) return
  const call = objectValue(data.tool_call) as ToolCall | null
  if (call === null) return
  const callId = callIdFromData(data)
  if (callId !== null) calls.set(callId, call)
}

function toolRenderItem(event: RuntimeEvent, call: ToolCall): ChatRenderItem | null {
  const data = objectValue(event.data)
  if (data === null) return null
  const name = supportedToolName(call?.function?.name)
  if (name === null) return null

  const args = toolArguments(call)
  const result = parseToolResult(data)
  const value = result.value
  const errorPayload = result.error === null ? {} : { error: result.error }
  const metadata = objectValue(value?.metadata)
  const output = stringValue(value?.output)
  const id = itemId(event)

  switch (name) {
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
    case "TerminalRead":
    case "TerminalStatus":
    case "TerminalList":
    case "TerminalResize":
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
      const payload: RenderToolPayloadMap["read"] = {
        filePath: stringValue(args.filePath),
        offset: numberValue(args.offset, 1),
        limit: numberValue(args.limit, 2000),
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
      const todos = source.flatMap((entry) => {
        const todo = objectValue(entry)
        if (
          todo === null
          || typeof todo.content !== "string"
          || (todo.status !== "pending" && todo.status !== "in_progress" && todo.status !== "completed" && todo.status !== "cancelled")
          || (todo.priority !== "high" && todo.priority !== "medium" && todo.priority !== "low")
        ) return []
        const status = todo.status as "pending" | "in_progress" | "completed" | "cancelled"
        const priority = todo.priority as "high" | "medium" | "low"
        return [{
          content: todo.content,
          status,
          priority,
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
}

export function renderItemFromDatabaseEvent(
  event: RuntimeEvent,
  toolCalls: Map<string, ToolCall> = new Map(),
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
    if (is_hh_error(original)) {
      return { id: itemId(event), type: "tool", name: "cancel", payload: { status: "failed", error: original } }
    }
    if (errorWithMessage(original)) {
      const error = normalize_error(original, { source: "host_cli", operation: "render_cancel" })
      return { id: itemId(event), type: "tool", name: "cancel", payload: { status: "failed", error } }
    }
    return null
  }

  rememberToolCall(event, toolCalls)

  if (event.type === "user_message" && typeof data.content === "string") {
    return { id: itemId(event), type: "user", content: data.content }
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
    return { id: itemId(event), type: "reply", content: data.content }
  }
  if (
    event.source === "provider"
    && event.type === "started"
    && data.phase === "summary"
  ) {
    return {
      id: itemId(event), type: "tool", name: "summary",
      payload: {
        status: "running",
        startedAtMs: Number(event.timestamp_ms),
        seconds: Math.max(0, Math.floor((Date.now() - Number(event.timestamp_ms)) / 1000)),
      },
    }
  }
  if (
    event.source === "provider"
    && event.type === "summary_snapshot"
    && data.phase === "summary"
  ) {
    const seconds = data.seconds
    return {
      id: itemId(event), type: "tool", name: "summary",
      payload: {
        status: "completed",
        ...(typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds >= 0 ? { seconds } : {}),
      },
    }
  }
  if (event.type === "tool_result") {
    const callId = callIdFromData(data)
    const call = callId === null ? undefined : toolCalls.get(callId)
    return call === undefined ? null : toolRenderItem(event, call)
  }
  return null
}

function renderEntries(
  events: readonly RuntimeEvent[],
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
    const item = renderItemFromDatabaseEvent(event, toolCalls)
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
          const started = entries[index]!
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
    if (row !== null && item !== null) entries.push({ row_position: row, item })
  }
  return { entries, unresolvedCallIds }
}

function firstRow(events: readonly RuntimeEvent[]): bigint | null {
  for (const event of events) {
    const row = rowPosition(event)
    if (row !== null) return row
  }
  return null
}

function lastRow(events: readonly RuntimeEvent[]): bigint | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const row = rowPosition(events[index]!)
    if (row !== null) return row
  }
  return null
}

function rowFromRenderItem(item: ChatRenderItem): bigint | null {
  if (typeof item.id !== "string" || !item.id.startsWith("db-row-")) return null
  try {
    return BigInt(item.id.slice("db-row-".length))
  } catch {
    return null
  }
}

function currentRenderEntries(renderBuffer: MutableChatRenderBuffer): RenderEntry[] {
  return renderBuffer.snapshot().flatMap((item) => {
    const row = rowFromRenderItem(item)
    return row === null ? [] : [{ row_position: row, item }]
  })
}

function sameRenderItem(left: ChatRenderItem, right: ChatRenderItem): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

export function createDatabaseChatCaller(
  database: DatabaseApi,
  location: DatabaseLocation,
  renderBuffer: MutableChatRenderBuffer,
  options: DatabaseChatCallerOptions = {},
): DatabaseChatCaller {
  const pageSize = options.pageSize ?? 120
  const maxPages = options.maxPages ?? 2
  const databaseReadLimit = options.databaseReadLimit ?? 120
  const maxItems = pageSize * maxPages
  if (!Number.isInteger(pageSize) || pageSize <= 0) throw hostError("create_database_chat_caller", "validation_error", "pageSize must be a positive integer", [{ pageSize }])
  if (!Number.isInteger(maxPages) || maxPages <= 0) throw hostError("create_database_chat_caller", "validation_error", "maxPages must be a positive integer", [{ maxPages }])
  if (!Number.isInteger(databaseReadLimit) || databaseReadLimit <= 0) {
    throw hostError("create_database_chat_caller", "validation_error", "databaseReadLimit must be a positive integer", [{ databaseReadLimit }])
  }

  let queue = Promise.resolve()

  const directionState = async (window: readonly RenderEntry[]) => {
    const first = window[0]?.row_position
    const last = window.at(-1)?.row_position
    if (first === undefined || last === undefined) {
      return { hasOlder: false, hasNewer: false }
    }
    const [older, newer] = await Promise.all([
      database.page(location.directory, location.file, first, 1),
      database.page(location.directory, location.file, undefined, 1, last),
    ])
    const lastItem = window.at(-1)?.item
    if (lastItem?.type === "tool" && lastItem.name === "cancel") {
      const projected = await fetchNewer(last)
      return {
        hasOlder: older.events.length > 0,
        hasNewer: projected.entries.length > 0 || projected.updates.some((update) => {
          const previous = window.find((entry) => entry.row_position === update.row_position)
          return previous !== undefined && !sameRenderItem(previous.item, update.item)
        }),
      }
    }
    return {
      hasOlder: older.events.length > 0,
      hasNewer: newer.events.length > 0,
    }
  }

  const fetchLatest = async (): Promise<{ entries: RenderEntry[]; hasOlder: boolean }> => {
    let before: bigint | undefined
    let rawEvents: RuntimeEvent[] = []
    let projected = { entries: [] as RenderEntry[], unresolvedCallIds: new Set<string>() }
    let more = true

    while ((projected.entries.length < pageSize || projected.unresolvedCallIds.size > 0) && more) {
      const page = await database.page(location.directory, location.file, before, databaseReadLimit)
      if (page.events.length === 0) {
        more = false
        break
      }
      rawEvents = [...page.events, ...rawEvents]
      projected = renderEntries(rawEvents)
      const cursor = firstRow(page.events)
      more = page.has_older && cursor !== null
      before = cursor ?? undefined
    }

    const collected = projected.entries
    const overflow = Math.max(0, collected.length - pageSize)
    return {
      entries: overflow === 0 ? collected : collected.slice(overflow),
      hasOlder: more || overflow > 0,
    }
  }

  const fetchOlder = async (before: bigint): Promise<{ entries: RenderEntry[]; hasOlder: boolean }> => {
    let cursor: bigint | undefined = before
    let rawEvents: RuntimeEvent[] = []
    let projected = { entries: [] as RenderEntry[], unresolvedCallIds: new Set<string>() }
    let more = true

    while ((projected.entries.length < pageSize || projected.unresolvedCallIds.size > 0) && more) {
      const page = await database.page(location.directory, location.file, cursor, databaseReadLimit)
      if (page.events.length === 0) {
        more = false
        break
      }
      rawEvents = [...page.events, ...rawEvents]
      projected = renderEntries(rawEvents)
      const first = firstRow(page.events)
      more = page.has_older && first !== null
      cursor = first ?? undefined
    }

    const collected = projected.entries
    const overflow = Math.max(0, collected.length - pageSize)
    return {
      entries: overflow === 0 ? collected : collected.slice(overflow),
      hasOlder: more || overflow > 0,
    }
  }

  const fetchNewer = async (after: bigint): Promise<{ entries: RenderEntry[]; updates: RenderEntry[]; hasNewer: boolean }> => {
    let cursor: bigint | undefined = after
    let forwardEvents: RuntimeEvent[] = []
    let projected = { entries: [] as RenderEntry[], unresolvedCallIds: new Set<string>() }
    let more = true
    let updates: RenderEntry[] = []

    while (projected.entries.length < pageSize && more) {
      const page = await database.page(location.directory, location.file, undefined, databaseReadLimit, cursor)
      if (page.events.length === 0) {
        more = false
        break
      }
      forwardEvents.push(...page.events)
      projected = renderEntries(forwardEvents)
      const last = lastRow(page.events)
      more = page.has_newer && last !== null
      cursor = last ?? undefined
    }

    if (projected.unresolvedCallIds.size > 0 && forwardEvents.length > 0) {
      let contextBefore = firstRow(forwardEvents)
      let contextEvents: RuntimeEvent[] = []
      let hasContext = contextBefore !== null

      while (projected.unresolvedCallIds.size > 0 && hasContext && contextBefore !== null) {
        const page = await database.page(
          location.directory,
          location.file,
          contextBefore,
          databaseReadLimit,
        )
        if (page.events.length === 0) break
        contextEvents = [...page.events, ...contextEvents]
        const contextProjection = renderEntries([...contextEvents, ...forwardEvents])
        updates = contextProjection.entries.filter((entry) => entry.row_position <= after
          && entry.item.type === "tool" && entry.item.name === "cancel" && entry.item.payload.status !== "running")
        projected = {
          entries: contextProjection.entries.filter((entry) => entry.row_position > after),
          unresolvedCallIds: contextProjection.unresolvedCallIds,
        }
        contextBefore = firstRow(page.events)
        hasContext = page.has_older && contextBefore !== null
      }
    }

    const collected = projected.entries
    const overflow = Math.max(0, collected.length - pageSize)
    return {
      entries: overflow === 0 ? collected : collected.slice(0, pageSize),
      updates,
      hasNewer: more || overflow > 0,
    }
  }

  const restoreLatest = async () => {
    const restored = await fetchLatest()
    const current = currentRenderEntries(renderBuffer)
    const target = restored.entries

    if (current.length === 0) {
      renderBuffer.batch([
        { type: "append", items: target.map((entry) => entry.item) },
      ])
      return
    }

    let overlapStart = -1
    if (target.length > 0) {
      overlapStart = current.findIndex((entry) => entry.row_position === target[0]!.row_position)
      if (overlapStart >= 0) {
        const overlapLength = Math.min(current.length - overlapStart, target.length)
        for (let index = 0; index < overlapLength; index += 1) {
          if (current[overlapStart + index]!.row_position !== target[index]!.row_position) {
            overlapStart = -1
            break
          }
        }
      }
    }

    const mutations: ChatRenderBufferMutation[] = []
    if (overlapStart >= 0) {
      if (overlapStart > 0) mutations.push({ type: "trim_start", count: overlapStart })
      const overlapLength = Math.min(current.length - overlapStart, target.length)
      for (let index = 0; index < overlapLength; index += 1) {
        const before = current[overlapStart + index]!
        const after = target[index]!
        if (!sameRenderItem(before.item, after.item) && typeof after.item.id === "string") {
          mutations.push({ type: "update", id: after.item.id, item: after.item })
        }
      }
      const appended = target.slice(overlapLength)
      if (appended.length > 0) {
        mutations.push({ type: "append", items: appended.map((entry) => entry.item) })
      }
    } else {
      mutations.push({ type: "trim_start", count: current.length })
      if (target.length > 0) {
        mutations.push({ type: "append", items: target.map((entry) => entry.item) })
      }
    }

    renderBuffer.batch(mutations)
  }

  const loadPage = async (request: ChatPageRequest) => {
    const current = currentRenderEntries(renderBuffer)
    if (request.direction === "older") {
      const before = current[0]?.row_position
      if (before === undefined) {
        renderBuffer.batch([], "older", {
          requestId: request.requestId,
          hasMore: false,
          hasOlder: false,
          hasNewer: false,
        })
        return
      }

      const loaded = await fetchOlder(before)
      const next = [...loaded.entries, ...current]
      const trimEnd = Math.max(0, next.length - maxItems)
      const window = trimEnd === 0 ? next : next.slice(0, next.length - trimEnd)
      const state = await directionState(window)

      renderBuffer.batch([
        { type: "prepend", items: loaded.entries.map((entry) => entry.item) },
        ...(trimEnd > 0 ? [{ type: "trim_end" as const, count: trimEnd }] : []),
      ], "older", {
        requestId: request.requestId,
        hasMore: state.hasOlder,
        hasOlder: state.hasOlder,
        hasNewer: state.hasNewer,
      })
      return
    }

    const after = current.at(-1)?.row_position
    if (after === undefined) {
      renderBuffer.batch([], "newer", {
        requestId: request.requestId,
        hasMore: false,
        hasOlder: false,
        hasNewer: false,
      })
      return
    }

    const loaded = await fetchNewer(after)
    const updates = loaded.updates.filter((entry) => current.some((previous) => previous.row_position === entry.row_position))
    const updated = current.map((entry) => updates.find((update) => update.row_position === entry.row_position) ?? entry)
    const next = [...updated, ...loaded.entries]
    const trimStart = Math.max(0, next.length - maxItems)
    const window = trimStart === 0 ? next : next.slice(trimStart)
    const state = await directionState(window)

    renderBuffer.batch([
      ...updates.flatMap((entry): ChatRenderBufferMutation[] => typeof entry.item.id === "string"
        ? [{ type: "update", id: entry.item.id, item: entry.item }] : []),
      { type: "append", items: loaded.entries.map((entry) => entry.item) },
      ...(trimStart > 0 ? [{ type: "trim_start" as const, count: trimStart }] : []),
    ], "newer", {
      requestId: request.requestId,
      hasMore: state.hasNewer,
      hasOlder: state.hasOlder,
      hasNewer: state.hasNewer,
    })
  }

  const requestBuffer: ChatRequestBuffer = {
    push(request) {
      queue = queue.then(() => loadPage(request)).catch((error) => {
        try {
          options.onError?.(error)
        } catch {
          // Do not turn reporting failures into a rejected pagination queue.
        }
      })
    },
  }

  return {
    requestBuffer,
    restoreLatest: () => queue = queue.then(restoreLatest),
    refreshLatest: () => queue = queue.then(restoreLatest),
    refreshAfterAppend: (rowPosition) => queue = queue.then(async () => {
      const current = currentRenderEntries(renderBuffer)
      const previous = await fetchOlder(rowPosition)
      const currentLast = current.at(-1)?.row_position
      const previousLast = previous.entries.at(-1)?.row_position
      const wasLatest = previousLast === undefined
        ? currentLast === undefined
        : currentLast === previousLast
      if (wasLatest) await restoreLatest()
    }),
  }
}
