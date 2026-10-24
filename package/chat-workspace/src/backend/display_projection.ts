import { createToolStatusParser } from "../../lib/tool_status/dist/tool_status.public.js"
import type { McpOrigin, ResultView } from "../../lib/tool_status/dist/tool_status.public.js"
import { toolRowId } from "../../internal/event_dispatcher/dist/dispatcher.public.js"
import type { ChatRenderItem } from "../protocol.public.js"
import { error, object } from "../protocol.public.js"
import { cancelRow, summaryRow } from "./history.js"
import { textRowId, userRowId } from "./transcript.js"

/** Payload policy belongs to the display owner; Database only executes the supplied type selection. */
export function displayPayloadTypes(document: unknown): string[] {
  if (!object(document) || !object(document.events)) throw error("display_projection", "Missing tool event selectors")
  const configured: string[] = []
  for (const key of ["snapshot", "result"]) {
    const selector = document.events[key]
    if (!object(selector) || !object(selector.match) || typeof selector.match.type !== "string" || !selector.match.type)
      throw error("display_projection", "Tool event selector needs a literal type", [{ key }])
    configured.push(selector.match.type)
  }
  return [...new Set(["user_message", "content_snapshot", "reasoning_snapshot", "started", "summary_snapshot",
    "cancel_started", "cancel_finished", "cancel_failed", ...configured])]
}

export type DisplayTool = {
  id: string; run_id: string; turn_id: string; call_id: string; snapshot_position: string;
  name: string; arguments: Record<string, unknown>; result?: unknown;
  terminal_id?: string; command_id?: number; row?: unknown
}
export function isDisplayTool(value: unknown): value is DisplayTool {
  return object(value) && typeof value.id === "string" && value.id.length > 0
    && typeof value.run_id === "string" && value.run_id.length > 0
    && typeof value.turn_id === "string" && value.turn_id.length > 0
    && typeof value.call_id === "string" && value.call_id.length > 0
    && typeof value.snapshot_position === "string" && /^\d+$/.test(value.snapshot_position)
    && typeof value.name === "string" && value.name.length > 0 && object(value.arguments)
    && (value.terminal_id === undefined || typeof value.terminal_id === "string")
    && (value.command_id === undefined || typeof value.command_id === "number"
      && Number.isSafeInteger(value.command_id) && value.command_id > 0)
}
export type DisplayEvent = { row_position?: number | bigint; timestamp_ms?: number | bigint | string;
  sequence?: number | bigint | string; source?: unknown; type?: unknown; data?: unknown; references?: unknown }
export function isDisplayEvent(value: unknown): value is DisplayEvent {
  return object(value) && (typeof value.row_position === "number" && Number.isSafeInteger(value.row_position)
    || typeof value.row_position === "bigint")
    && (typeof value.timestamp_ms === "number" && Number.isSafeInteger(value.timestamp_ms)
      || typeof value.timestamp_ms === "bigint" || typeof value.timestamp_ms === "string")
}
export type DisplayTerminalChange = { terminal_id: string; command_id: number; revision: string }
export type DisplayProjectionAccess = {
  tool: (identity: { run_id?: string; turn_id?: string; call_id?: string;
    terminal_id?: string; command_id?: number }) => Promise<DisplayTool | null>
  row: (id: string) => Promise<ChatRenderItem | null>
  terminal: (terminalId: string, commandId: number) => Promise<{ ansiBase64: string; completed: boolean }>
}

/** Deterministic event order is owned by the caller. This reducer keeps one
 * stable display identity for a tool snapshot, later result, and PTY finish.
 * All lookup operations are keyed: no scan over historical events or rows.
 */
export function createDisplayProjection(owner: string, document: unknown, access: DisplayProjectionAccess) {
  const parser = createToolStatusParser(document)
  const rows = new Map<string, ChatRenderItem>()
  const tools = new Map<string, DisplayTool>()
  const resultView = (value: unknown): ResultView | undefined => {
    if (value === undefined) return undefined
    if (!object(value) || typeof value.success !== "boolean" || typeof value.failureMessage !== "string"
      || !("value" in value) || !("error" in value))
      throw error("display_projection", "Invalid persisted tool ResultView")
    return { success: value.success, failureMessage: value.failureMessage,
      value: value.value, error: value.error,
      ...(typeof value.rawContent === "string" ? { rawContent: value.rawContent } : {}),
      ...(typeof value.imageSrc === "string" ? { imageSrc: value.imageSrc } : {}) }
  }
  const stamp = (value: unknown) => {
    if (!(typeof value === "number" || typeof value === "bigint" || typeof value === "string"))
      throw error("display_projection", "Invalid event timestamp")
    const time = Number(value)
    if (!Number.isSafeInteger(time) || time < 0) throw error("display_projection", "Invalid event timestamp")
    return time
  }
  const ref = (event: DisplayEvent, name: string) => {
    if (!Array.isArray(event.references)) return undefined
    const found: unknown = event.references.find((r: unknown) => object(r) && r.type === name)
    return object(found) && typeof found.value === "string" ? found.value : undefined
  }
  const run = (event: DisplayEvent) => ref(event, "desktop_run_id") ?? "legacy-history"
  const position = (event: DisplayEvent) => {
    const n = event.row_position
    if (!(typeof n === "bigint" || typeof n === "number" && Number.isSafeInteger(n)) || BigInt(n) < 1n)
      throw error("display_projection", "Event has no durable row_position")
    return BigInt(n).toString()
  }
  const currentRow = async (id: string) => rows.get(id) ?? await access.row(id) ?? undefined
  const currentTool = async (identity: Parameters<DisplayProjectionAccess["tool"]>[0]) => {
    const matches = [...tools.values()].filter(tool => {
      if (!identity.terminal_id) return tool.run_id === identity.run_id && tool.call_id === identity.call_id
        && (!identity.turn_id || tool.turn_id === identity.turn_id)
      if (tool.terminal_id === identity.terminal_id && tool.command_id === identity.command_id) return true
      if (!object(tool.result) || !object(tool.result.value)) return false
      const result = tool.result.value
      return Array.isArray(result.commands) && result.commands.some((entry: unknown) => object(entry)
        && (entry.terminalId ?? entry.terminal_id ?? result.terminalId) === identity.terminal_id
        && (entry.commandId ?? entry.command_id) === identity.command_id)
    })
    if (matches.length) return matches.at(-1)!
    const found = await access.tool(identity)
    if (found) {
      if (!object(found.arguments) || !found.id || !found.name || !found.snapshot_position
        || !found.run_id || !found.turn_id || !found.call_id)
        throw error("display_projection", "Invalid persisted tool correlation")
      tools.set(found.id, found)
    }
    return found
  }
  const projectTool = async (tool: DisplayTool, timestamp?: number, origin?: McpOrigin) => {
    if (!parser.hasTool(tool.name, origin)) return
    const previous = await currentRow(tool.id)
    const result = resultView(tool.result)
    // Native TerminalRun now owns command batches for both new and existing
    // terminals. Historical TerminalWrite rows retain their old batch format.
    const batchValue = (tool.name === "TerminalRun" || tool.name === "TerminalWrite")
      && object(result?.value) && result.value.batch === true
      ? result.value : null
    const history = !batchValue && tool.terminal_id && tool.command_id
      ? await access.terminal(tool.terminal_id, tool.command_id) : undefined
    if (history && (typeof history.ansiBase64 !== "string" || typeof history.completed !== "boolean"))
      throw error("display_projection", "Invalid terminal history")
    const projected = parser.project(tool.name, tool.arguments, result, history, origin)
    const terminal = projected.lifecycle === "terminal_command"
    let batchCompleted: boolean | undefined
    if (batchValue) {
      if (!Array.isArray(batchValue.commands) || batchValue.commands.length === 0)
        throw error("display_projection", "Terminal batch lacks command identities")
      const entries = await Promise.all(batchValue.commands.map(async (entry: unknown, index: number) => {
        if (!object(entry)) throw error("display_projection", "Invalid terminal batch entry", [{ index }])
        const terminalId = entry.terminalId ?? entry.terminal_id ?? batchValue.terminalId
        const commandId = entry.commandId ?? entry.command_id
        if ((commandId === undefined || commandId === null) && entry.status === "failed") return null
        if (typeof terminalId !== "string" || !terminalId.startsWith("term-")
          || typeof commandId !== "number" || !Number.isSafeInteger(commandId) || commandId <= 0)
          throw error("display_projection", "Invalid terminal batch command identity", [{ index }])
        const data = await access.terminal(terminalId, commandId)
        if (!data || typeof data.ansiBase64 !== "string" || typeof data.completed !== "boolean")
          throw error("display_projection", "Invalid terminal batch history", [{ index }])
        return { terminalId, commandId, index, ansiBase64: data.ansiBase64, completed: data.completed }
      }))
      const streams = entries.filter((entry): entry is NonNullable<typeof entry> => entry !== null)
      projected.payload.streams = streams
      batchCompleted = streams.every(stream => stream.completed)
      if (object(projected.payload.result)) projected.payload.result = {
        ...projected.payload.result,
        commands: batchValue.commands.map((entry: unknown, index: number) => {
          if (!object(entry) || !streams.some(stream => stream.index === index && stream.completed)) return entry
          const failed = entry.status === "failed" || entry.status === "killed"
            || typeof entry.exitCode === "number" && entry.exitCode !== 0
          return { ...entry, status: failed ? entry.status === "killed" ? "killed" : "failed" : "completed",
            running: false }
        }),
      }
    }
    const completed = result !== undefined && (!terminal || (batchValue
      ? batchCompleted === true : history?.completed === true || !result.success && !tool.terminal_id))
    if (terminal && result?.success === true && !tool.terminal_id && !batchValue)
      throw error("display_projection", "Successful terminal tool has no command identity")
    const began = previous?.type === "tool" && previous.lifecycle?.startedAtMs !== undefined
      ? previous.lifecycle.startedAtMs : timestamp
    if (began === undefined) throw error("display_projection", "Tool projection lacks its start time")
    const row: ChatRenderItem = { id: tool.id, type: "tool", name: projected.renderer, callId: tool.call_id,
      payload: projected.payload,
      lifecycle: { status: completed ? "completed" : "running", startedAtMs: began,
        ...(completed ? { finishedAtMs: previous?.type === "tool" && previous.lifecycle?.finishedAtMs !== undefined
          ? previous.lifecycle.finishedAtMs : Math.max(began, timestamp ?? Date.now()) } : {}) } }
    rows.set(tool.id, row)
  }
  return {
    async event(event: DisplayEvent) {
      if (!object(event.data)) {
        // Events unrelated to display rows may contain primitive data.
        if (event.type === "tool_snapshot" || event.type === "tool_result")
          throw error("display_projection", "Tool event lacks data")
        return
      }
      const idRun = run(event), stream = ref(event, "stream_id")
      const timestamp = stamp(event.timestamp_ms)
      let row: ChatRenderItem | undefined
      if (event.type === "user_message" && typeof event.data.content === "string") {
        const inputId = typeof event.data.input_id === "string"
          ? event.data.input_id : `db:${position(event)}`
        row = { id: userRowId(owner, inputId), type: "user", content: event.data.content, inputId,
          ...(Array.isArray(event.data.images) ? { images: event.data.images } : {}) }
      }
      if (event.source === "provider" && stream && event.data.phase === "request") {
        if (event.type === "content_snapshot" && typeof event.data.content === "string")
          row = { id: textRowId(owner, idRun, stream, "content"), type: "reply", content: event.data.content, streamId: stream }
        if (event.type === "reasoning_snapshot" && typeof event.data.reasoning === "string")
          row = { id: textRowId(owner, idRun, stream, "reasoning"), type: "thinking", content: event.data.reasoning, streamId: stream }
      }
      const summary = summaryRow(owner, idRun, event)
      if (summary) row = summaryRow(owner, idRun, event, await currentRow(summary.id!))!
      const parsed = parser.parse(event)
      if (parsed?.kind === "snapshot") {
        const id = toolRowId(owner, idRun, parsed.turnId, parsed.callId)
        const known = await currentTool({ run_id: idRun, turn_id: parsed.turnId, call_id: parsed.callId })
        if (known && known.id === id) {
          if (known.name !== parsed.name || JSON.stringify(known.arguments) !== JSON.stringify(parsed.arguments))
            throw error("display_projection", "Tool snapshot identity changed its arguments")
          return // A repeated snapshot must not undo a terminal result.
        }
        const tool: DisplayTool = { id, run_id: idRun, turn_id: parsed.turnId, call_id: parsed.callId,
          snapshot_position: position(event), name: parsed.name, arguments: parsed.arguments }
        tools.set(id, tool)
        await projectTool(tool, timestamp, parsed.origin)
        return
      }
      if (parsed?.kind === "result") {
        const tool = await currentTool({ run_id: idRun, call_id: parsed.callId, ...(parsed.turnId ? { turn_id: parsed.turnId } : {}) })
        if (!tool) throw error("display_projection", "Tool result has no durable snapshot", [
          { owner, run_id: idRun, call_id: parsed.callId, position: position(event) }])
        if (tool.result !== undefined && JSON.stringify(tool.result) !== JSON.stringify(parsed.result))
          throw error("display_projection", "Tool result changed for an existing identity")
        tool.result = parsed.result
        if (parser.hasTool(tool.name) && parser.project(tool.name, tool.arguments).lifecycle === "terminal_command"
          && object(parsed.result.value)) {
          const native = parsed.result.value
          const terminalId = native.terminal_id ?? native.terminalId
          const commandId = native.command_id ?? native.commandId
          if ((tool.name === "TerminalRun" || tool.name === "TerminalWrite") && native.batch === true) {
            if (!Array.isArray(native.commands) || !native.commands.length)
              throw error("display_projection", "Terminal batch lacks native commands")
            const first = native.commands.find((entry: unknown) => object(entry)
              && (entry.commandId !== undefined && entry.commandId !== null
                || entry.command_id !== undefined && entry.command_id !== null))
            if (first !== undefined) {
              if (!object(first) || typeof (first.terminalId ?? first.terminal_id ?? terminalId) !== "string"
                || typeof (first.commandId ?? first.command_id) !== "number"
                || !Number.isSafeInteger(first.commandId ?? first.command_id)
                || Number(first.commandId ?? first.command_id) <= 0)
                throw error("display_projection", "Invalid batch native command identity")
              tool.terminal_id = (first.terminalId ?? first.terminal_id ?? terminalId) as string
              tool.command_id = (first.commandId ?? first.command_id) as number
            }
          } else if (terminalId !== undefined || commandId !== undefined) {
            if (typeof terminalId !== "string" || typeof commandId !== "number"
              || !Number.isSafeInteger(commandId) || commandId <= 0)
              throw error("display_projection", "Invalid native terminal identity")
            tool.terminal_id = terminalId; tool.command_id = commandId
          }
        }
        tools.set(tool.id, tool)
        await projectTool(tool, timestamp, parsed.origin)
        return
      }
      const cancel = cancelRow(owner, idRun, { source: String(event.source), type: String(event.type),
        data: event.data, timestamp_ms: timestamp })
      if (cancel) {
        const previous = await currentRow(cancel.id!)
        if (previous?.type === "tool" && previous.lifecycle && cancel.lifecycle)
          cancel.lifecycle.startedAtMs = previous.lifecycle.startedAtMs
        row = cancel
      }
      if (row?.id) rows.set(row.id, row)
    },
    async terminal(change: DisplayTerminalChange) {
      const tool = await currentTool({ terminal_id: change.terminal_id, command_id: change.command_id })
      if (tool) await projectTool(tool)
    },
    changes: () => ({ rows: [...rows.entries()].map(([id, row]) => ({ id, row })),
      tools: [...tools.values()].map(({ row: _unused, ...tool }) => tool) }),
  }
}
