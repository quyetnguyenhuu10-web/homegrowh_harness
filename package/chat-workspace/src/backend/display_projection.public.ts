import type { ChatRenderItem, ProtocolError } from "@hh/desktop-protocol/types"
import { createHash } from "node:crypto"

// Original Root display_projection.ts body is preserved below. These three
// original supporting contracts are colocated here so the Workspace service
// does not load any Root-owned implementation at runtime.
export type DisplayTool = {
  id: string;
  run_id: string;
  turn_id: string;
  call_id: string;
  snapshot_position: string;
  name: string;
  arguments: Record<string, unknown>;
  result?: unknown;
  terminal_id?: string;
  command_id?: number;
  row?: unknown;
}
export type DisplayEvent = {
  row_position?: number | bigint;
  timestamp_ms?: number | bigint | string;
  sequence?: number | bigint | string;
  source?: unknown;
  type?: unknown;
  data?: unknown;
  references?: unknown;
}
export type DisplayTerminalChange = {
  terminal_id: string;
  command_id: number;
  revision: string;
}

type Channel = "content" | "reasoning"
function textRowId(owner: string, run: string, stream: string, channel: Channel): string {
  return `text-${createHash("sha256").update(JSON.stringify([owner, run, stream, channel])).digest("hex")}`
}
const userRowId = (_owner: string, inputId: string) => inputId
const sessionDurationRowId = (owner: string, sendId: string) =>
  `session-duration:${JSON.stringify([owner, sendId])}`

type ImageAsset = { id: string; mime: string; size: number; kind?: "image" }
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
function generatedImageRow<TImage extends ImageAsset = ImageAsset>(owner: string, run: string, event: {
  source?: unknown; type?: unknown; data?: unknown
}): { id: string; type: "generated_image"; status: "running" | "generating" | "completed" | "failed";
  images: TImage[] } | null {
  if (event.source !== "chat_workspace" || event.type !== "generated_image"
    || !record(event.data) || typeof event.data.output_item_id !== "string"
    || !event.data.output_item_id || !Array.isArray(event.data.images)) return null
  const images = event.data.images
  const status = event.data.status ?? "completed"
  if (!["running", "generating", "completed", "failed"].includes(String(status)))
    throw Error("Generated image event has invalid lifecycle")
  if ((status === "completed") !== (images.length > 0))
    throw Error("Generated image lifecycle does not match asset availability")
  if (!images.every((image: unknown) => record(image) && /^[0-9a-f]{64}$/.test(String(image.id))
    && typeof image.mime === "string" && Number.isSafeInteger(image.size) && Number(image.size) > 0))
    throw Error("Generated image event has invalid asset metadata")
  return { id: `generated-image:${owner}:${run}:${event.data.output_item_id}`,
    type: "generated_image", status: status as "running" | "generating" | "completed" | "failed",
    images: images as TImage[] }
}
export type DisplayProjectionAccess = {
  tool: (identity: {run_id?:string;turn_id?:string;call_id?:string;terminal_id?:string;command_id?:number}) => Promise<DisplayTool|null>
  row: (id:string) => Promise<ChatRenderItem|null>
  terminal: (terminalId:string,commandId:number) => Promise<{ansiBase64:string;completed:boolean}>
}
/** Structural dependency port. Real Tool Status/Dispatcher operations are supplied by Host Public. */
type ResultView = {success:boolean;value:unknown;error:unknown;failureMessage:string;imageSrc?:string;images?:{src:string}[];rawContent?:string}
type McpOrigin = {kind:"mcp";tool_name:string;server_id:string;server_name:string;generation:string}
  | {kind:"mcp";role:"manager";tool_name:"ListMcp"|"LoadMcp"}
type ToolSnapshot = {kind:"snapshot";turnId:string;toolIndex:string;callId:string;name:string;arguments:Record<string,unknown>;ready:true;origin?:McpOrigin}
type ToolResult = {kind:"result";callId:string;turnId?:string;result:ResultView;origin?:McpOrigin}
export type DisplayProjectionPorts = {
  createToolStatusParser(document:unknown): {
    parse(event:unknown):ToolSnapshot|ToolResult|null
    hasTool(name:string,origin?:McpOrigin):boolean
    project(name:string,args:Record<string,unknown>,result?:ResultView,history?:Record<string,unknown>,origin?:McpOrigin):{renderer:string;lifecycle:"ordinary"|"terminal_command";payload:Record<string,unknown>}
  }
  parseRetryEvent(event:unknown):{kind:"started"|"finished"|"failed";turnId:string;originTurnId:string;attempt:number;maximum:number}|null
  toolRowId(owner:string,run:string,turnId:string,callId:string):string
  error(operation:string,message:string,data?:unknown[]):ProtocolError
  object(value:unknown):value is Record<string,unknown>
  isRenderItem(value:unknown):value is ChatRenderItem
}
/** Same authored projection and native identities, composed by Public without importing it. */
export function createDisplayProjectionOwner(ports:DisplayProjectionPorts) {
  const {createToolStatusParser,parseRetryEvent,toolRowId,error,object,isRenderItem}=ports



/** Payload policy belongs to the display owner; Database only executes the supplied type selection. */
function displayPayloadTypes(document: unknown): string[] {
  if (!object(document) || !object(document.events)) throw error("display_projection", "Missing tool event selectors")
  const configured: string[] = []
  for (const key of ["snapshot", "result"]) {
    const selector = document.events[key]
    if (!object(selector) || !object(selector.match) || typeof selector.match.type !== "string" || !selector.match.type)
      throw error("display_projection", "Tool event selector needs a literal type", [{ key }])
    configured.push(selector.match.type)
    if (Array.isArray(selector.match.additionalTypes))
      for (const type of selector.match.additionalTypes)
        if (typeof type === "string" && type) configured.push(type)
  }
  return [...new Set(["user_message", "content_snapshot", "reasoning_snapshot", "generated_image", "file_changes", "file_undo_update", "started", "summary_snapshot",
    "first_ai_row_started", "session_finished", "session_failed",
    "summary_started", "summary_finished", "summary_failed",
    "terminal_exited",
    "cancel_started", "cancel_finished", "cancel_failed",
    "request_retry_started", "request_retry_attempt_failed", "request_retry_exhausted", "request_retry_failed",
    "request_retry_finished",
    "retry_waiting", "retry_display_settled", ...configured])]
}


function isDisplayTool(value: unknown): value is DisplayTool {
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

function isDisplayEvent(value: unknown): value is DisplayEvent {
  return object(value) && (typeof value.row_position === "number" && Number.isSafeInteger(value.row_position)
    || typeof value.row_position === "bigint")
    && (typeof value.timestamp_ms === "number" && Number.isSafeInteger(value.timestamp_ms)
      || typeof value.timestamp_ms === "bigint" || typeof value.timestamp_ms === "string")
}


/** Deterministic event order is owned by the caller. This reducer keeps one
 * stable display identity for a tool snapshot, later result, and PTY finish.
 * All lookup operations are keyed: no scan over historical events or rows.
 */
function createDisplayProjection(owner: string, document: unknown, access: DisplayProjectionAccess) {
  const parser = createToolStatusParser(document)
  const rows = new Map<string, ChatRenderItem>()
  const tools = new Map<string, DisplayTool>()
  const retractedRuns = new Set<string>()
  const resultView = (value: unknown): ResultView | undefined => {
    if (value === undefined) return undefined
    if (!object(value) || typeof value.success !== "boolean" || typeof value.failureMessage !== "string"
      || !("value" in value) || !("error" in value))
      throw error("display_projection", "Invalid persisted tool ResultView")
    let images: { src: string }[] | undefined
    if (value.images !== undefined) {
      if (!Array.isArray(value.images)) throw error("display_projection", "Invalid persisted tool image sources")
      images = []
      const entries: unknown[] = value.images
      for (const image of entries) {
        if (!object(image) || typeof image.src !== "string" || !image.src)
          throw error("display_projection", "Invalid persisted tool image sources")
        images.push({ src: image.src })
      }
    }
    return { success: value.success, failureMessage: value.failureMessage,
      value: value.value, error: value.error,
      ...(typeof value.rawContent === "string" ? { rawContent: value.rawContent } : {}),
      ...(typeof value.imageSrc === "string" ? { imageSrc: value.imageSrc } : {}),
      ...(images !== undefined ? { images } : {}) }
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
        && (entry.commandId ?? entry.command_id ?? 1) === identity.command_id)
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
      if (tool.name === "TerminalRun" && (!Array.isArray(projected.payload.nativeCommands)
        || projected.payload.nativeCommands.length !== batchValue.commands.length))
        throw error("display_projection", "TerminalRun DSL lost per-command terminal identities")
      const entries = await Promise.all(batchValue.commands.map(async (entry: unknown, index: number) => {
        if (!object(entry)) throw error("display_projection", "Invalid terminal batch entry", [{ index }])
        const terminalId = entry.terminalId ?? entry.terminal_id ?? batchValue.terminalId
        const commandId = entry.commandId ?? entry.command_id ?? 1 // Historical SQLite slot; terminalId is the new native identity.
        if (entry.status === "failed") return null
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
      const previousCommands = previous?.type === "tool" && previous.name === tool.name
        && object(previous.payload.result) && Array.isArray(previous.payload.result.commands)
        ? previous.payload.result.commands : []
      if (object(projected.payload.result)) projected.payload.result = {
        ...projected.payload.result,
        commands: batchValue.commands.map((entry: unknown, index: number) => {
          if (!object(entry)) return entry
          // The tool result is immutable, but terminal_exited can arrive after
          // it. Retain that command's native clock from the prior projection
          // on subsequent stream revisions and cache rebuilds.
          const previousCommand = previousCommands[index]
          const native = { ...entry }
          if (object(previousCommand) && previousCommand.terminalId === entry.terminalId)
            for (const field of ["startedAtMs", "finishedAtMs"])
              if (!Number.isSafeInteger(native[field]) && Number.isSafeInteger(previousCommand[field]))
                native[field] = previousCommand[field]
          if (!streams.some(stream => stream.index === index && stream.completed)) return native
          // ExitCode reflects a script's result (e.g. pytest's collection
          // error), not a failure of TerminalRun's native execution.
          const failed = native.status === "failed" || native.status === "killed"
          return { ...native, status: native.status === "stopped_by_user" ? "stopped_by_user"
            : failed ? native.status === "killed" ? "killed" : "failed" : "completed",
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
    rows.set(tool.id, { ...row, sendId: tool.run_id })
  }
  return {
    async event(event: DisplayEvent) {
      if (!object(event.data)) {
        // Events unrelated to display rows may contain primitive data.
        if (["tool_snapshot", "tool_result", "tool_batch_snapshot", "tool_batch_result"].includes(String(event.type)))
          throw error("display_projection", "Tool event lacks data")
        return
      }
      const idRun = run(event), stream = ref(event, "stream_id")
      const timestamp = stamp(event.timestamp_ms)
      let row: ChatRenderItem | undefined
      if (event.type === "user_message"
        && event.data.user_message_failed === true
        && event.data.user_message_failure_stage === "before_request") {
        // This is proof of a failed, pre-model Send. It invalidates its entire
        // display group, including retry/tool/assistant rows, not the raw DB.
        // An interleaved user input must not retract an unrelated run.
        if (idRun !== "legacy-history" && event.data.input_id === idRun)
          retractedRuns.add(idRun)
        return
      }
      if (retractedRuns.has(idRun)) return
      if (event.type === "user_message" && typeof event.data.content === "string") {
        // Explicit backend failure field. Never infer an unsuccessful Send from
        // unrelated native Request or Cancel events.
        // The earlier failure flag without a stage was also applied to
        // started Requests. It must NOT suppress those cached user turns.
        if (event.data.user_message_failed === true
          && event.data.user_message_failure_stage === "before_request") return
        const inputId = typeof event.data.input_id === "string"
          ? event.data.input_id : `db:${position(event)}`
        const submitted = event.data.send_started_at_ms
        const startedAt = typeof submitted === "number" && Number.isSafeInteger(submitted)
          && submitted >= 0 && submitted <= timestamp ? submitted : timestamp
        row = { id: userRowId(owner, inputId), type: "user", content: event.data.content, inputId, timestampMs: startedAt,
          // An intervening user bubble can be in an existing native loop.
          // Keep the durable Session owner so history groups it with the
          // original Send rather than starting another work-duration group.
          ...(idRun !== "legacy-history" && idRun !== inputId ? { sendId: idRun } : {}),
          ...(Array.isArray(event.data.images) ? { images: event.data.images } : {}) }
      }
      if (event.source === "chat_workspace" && event.type === "first_ai_row_started"
        && idRun !== "legacy-history" && typeof event.data.row_id === "string"
        && typeof event.data.row_type === "string") {
        const user = await currentRow(userRowId(owner, idRun))
        if (user?.type === "user" && user.inputId === idRun && user.id) {
          rows.set(user.id, { ...user, firstAiRowAtMs: timestamp })
          // In one native batch the terminal event may have preceded the
          // first published text row. Reconcile when its marker arrives.
          const ended = user.sessionEndedAtMs
          if (typeof ended === "number" && Number.isSafeInteger(ended) && ended >= timestamp)
            rows.set(sessionDurationRowId(owner, idRun), {
              id: sessionDurationRowId(owner, idRun), type: "session_duration",
              sendId: idRun, firstAiRowAtMs: timestamp, sessionEndedAtMs: ended,
              sendStartedAtMs: typeof user.timestampMs === "number" && user.timestampMs <= ended
                ? user.timestampMs : timestamp,
            })
        }
        return
      }
      if (event.source === "sessions_v2" && idRun !== "legacy-history"
        && ["session_finished", "session_failed", "cancel_finished"].includes(String(event.type))) {
        const user = await currentRow(userRowId(owner, idRun))
        const started = user?.type === "user" ? user.firstAiRowAtMs : undefined
        if (user?.type === "user" && user.id && started === undefined)
          rows.set(user.id, { ...user, sessionEndedAtMs: user.sessionEndedAtMs ?? timestamp })
        const sendStarted = user?.type === "user" && typeof user.timestampMs === "number"
          && user.timestampMs <= timestamp ? user.timestampMs : undefined
        const first = typeof started === "number" && Number.isSafeInteger(started)
          && started >= 0 && started <= timestamp ? started : sendStarted
        if (first !== undefined && user?.type === "user")
          row = { id: sessionDurationRowId(owner, idRun), type: "session_duration",
            sendId: idRun, firstAiRowAtMs: first, sessionEndedAtMs: timestamp,
            ...(sendStarted === undefined ? {} : { sendStartedAtMs: sendStarted }) }
      }
      if (event.type === "generated_image")
        row = generatedImageRow(owner, idRun, event) ?? undefined
      if ((event.type === "file_changes" || event.type === "file_undo_update")
        && event.source === "chat_workspace" && object(event.data.row)) {
        const change = event.data.row
        if (change.type !== "file_changes" || change.conversationId !== owner
          || typeof change.id !== "string" || change.id !== `file-changes:${owner}:${change.sendId}`)
          throw error("display_projection", "Invalid file change row identity")
        row = change as ChatRenderItem
      }
      if (event.source === "provider" && stream && event.data.phase === "request") {
        if (event.type === "content_snapshot" && typeof event.data.content === "string")
          row = { id: textRowId(owner, idRun, stream, "content"), type: "reply", content: event.data.content, streamId: stream }
        if (event.type === "reasoning_snapshot" && typeof event.data.reasoning === "string")
          row = { id: textRowId(owner, idRun, stream, "reasoning"), type: "thinking", content: event.data.reasoning, streamId: stream }
      }
      const summary = summaryRow(owner, idRun, event)
      if (summary) row = summaryRow(owner, idRun, event, await currentRow(summary.id!)) ?? undefined
      if (event.source === "sessions_v2" && event.type === "terminal_exited"
        && object(event.data) && typeof event.data.terminalId === "string"
        && typeof event.data.startedAtMs === "number"
        && Number.isSafeInteger(event.data.startedAtMs) && event.data.startedAtMs >= 0
        && typeof event.data.finishedAtMs === "number"
        && Number.isSafeInteger(event.data.finishedAtMs)
        && event.data.finishedAtMs >= event.data.startedAtMs) {
        const tool = await currentTool({ terminal_id: event.data.terminalId, command_id: 1 })
        if (tool?.name === "TerminalRun") {
          await projectTool(tool, timestamp)
          const row = rows.get(tool.id)
          if (row?.type === "tool" && object(row.payload.result)
            && Array.isArray(row.payload.result.commands)) {
            const terminalId = event.data.terminalId
            const startedAtMs = event.data.startedAtMs, finishedAtMs = event.data.finishedAtMs
            rows.set(tool.id, { ...row, payload: { ...row.payload,
              result: { ...row.payload.result,
                commands: row.payload.result.commands.map((command: unknown) =>
                  object(command) && command.terminalId === terminalId
                    ? { ...command, startedAtMs, finishedAtMs } : command),
              },
            } })
          }
        }
        return
      }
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
          const commandId = native.command_id ?? native.commandId ?? (terminalId ? 1 : undefined)
          if ((tool.name === "TerminalRun" || tool.name === "TerminalWrite") && native.batch === true) {
            if (!Array.isArray(native.commands) || !native.commands.length)
              throw error("display_projection", "Terminal batch lacks native commands")
            const first = native.commands.find((entry: unknown) => object(entry)
              && entry.status !== "failed" && typeof (entry.terminalId ?? entry.terminal_id ?? terminalId) === "string")
            if (first !== undefined) {
              if (!object(first) || typeof (first.terminalId ?? first.terminal_id ?? terminalId) !== "string")
                throw error("display_projection", "Invalid batch native command identity")
              tool.terminal_id = (first.terminalId ?? first.terminal_id ?? terminalId) as string
              tool.command_id = (first.commandId ?? first.command_id ?? 1) as number
            }
          } else if (terminalId !== undefined || commandId !== undefined) {
            if (typeof terminalId !== "string" || typeof commandId !== "number"
              || !Number.isSafeInteger(commandId) || commandId <= 0)
              throw error("display_projection", "Invalid native terminal identity")
            tool.terminal_id = terminalId; tool.command_id = 1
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
      const retryEvent = { source: String(event.source), type: String(event.type),
        data: event.data, timestamp_ms: timestamp }
      const retryId = retryEventRowId(owner, idRun, retryEvent)
      const retryPrevious = retryId ? await currentRow(retryId) : undefined
      const retry = retryId ? retryAttemptFailureRow(owner, idRun, retryEvent, retryPrevious ?? undefined)
        ?? retryRow(owner, idRun, retryEvent, retryPrevious ?? undefined) : null
      if (retry) row = retry
      if (retryEvent.source === "chat_workspace" && retryEvent.type === "retry_waiting") {
        const origin = object(retryEvent.data) ? retryEvent.data.origin_turn_id : undefined
        const previous = typeof origin === "string"
          ? await currentRow(retryRowId(owner, idRun, origin)) : undefined
        const waiting = retryWaitingRow(owner, idRun, retryEvent, previous)
        if (waiting) row = waiting
      }
      const settled = retrySettledRow(owner, idRun, retryEvent)
      if (settled) row = settled
      if (row?.id) rows.set(row.id, row.type === "file_changes"
        ? row : { ...row, sendId: idRun })
    },
    async terminal(change: DisplayTerminalChange) {
      const tool = await currentTool({ terminal_id: change.terminal_id, command_id: change.command_id })
      if (tool) await projectTool(tool)
    },
    changes: () => ({ rows: [...rows.entries()].map(([id, row]) => ({ id, row })),
      tools: [...tools.values()].map(({ row: _unused, ...tool }) => tool) }),
  }
}

// Live and restored display policy belong to one projection owner.
/** The native command ID is allocated before the command is dispatched. Both
 * the local pending row and native events share this exact identity. */
function cancelRowId(owner: string, run: string, commandId: string | number | bigint): string {
  if (!/^[1-9]\d*$/.test(String(commandId)))
    throw error("cancel", "Cancel command identity must be a positive integer")
  return `cancel:${owner}:${run}:${String(commandId)}`
}

function pendingCancelRow(owner: string, run: string, commandId: bigint,
  startedAtMs = Date.now()): Extract<ChatRenderItem, { type: "tool" }> {
  return { id: cancelRowId(owner, run, commandId), type: "tool", name: "cancel",
    payload: { status: "running" },
    lifecycle: { status: "running", startedAtMs } }
}

/** Native Cancel events identify one row for both live updates and DB recovery. */
function cancelRow(owner: string, run: string, event: {
  source: string; type: string; data: unknown; timestamp_ms?: number | bigint
}): Extract<ChatRenderItem, { type: "tool" }> | null {
  if (event.source !== "sessions_v2" || (event.type !== "cancel_started"
    && event.type !== "cancel_finished" && event.type !== "cancel_failed")) return null
  if (!object(event.data) || !/^[1-9]\d*$/.test(String(event.data.command_id)))
    throw error("cancel", "Native Cancel event has no valid command identity")
  const status = event.type === "cancel_started" ? "running"
    : event.type === "cancel_finished" ? "completed" : "failed"
  const at = Number(event.timestamp_ms)
  if (!Number.isSafeInteger(at) || at < 0) throw error("cancel", "Invalid Cancel timestamp")
  return { id: cancelRowId(owner, run, String(event.data.command_id)),
    type: "tool", name: "cancel", payload: { status,
      ...(status === "failed" ? { error: event.data.error } : {}) },
    lifecycle: { status, startedAtMs: at,
      ...(status === "running" ? {} : { finishedAtMs: at }) } }
}

type RetryRow = Extract<ChatRenderItem, { type: "tool" }> & {
  name: "retry"
  payload: { status: "running" | "completed" | "failed"; attempt: number; maximum: number;
    turnId: string; waitUntilMs?: number; upcomingAttempt?: number; lastFailedAttempt?: number }
}
const retryRowId = (owner: string, run: string, originTurnId: string) =>
  `retry:${owner}:${run}:${originTurnId}`
/** A retry succeeds at the first confirmed model token/tool call of its own
 * native turn, not when that potentially long-running request finally ends. */
function retryModelConfirmed(event: { source: string; type: string; data: unknown },
  previous?: ChatRenderItem): boolean {
  return event.source === "sessions_v2" && event.type === "model_response_started"
    && object(event.data) && (typeof event.data.turn_id === "bigint" && event.data.turn_id > 0n
      || typeof event.data.turn_id === "number" && Number.isSafeInteger(event.data.turn_id)
        && event.data.turn_id > 0)
    && previous?.type === "tool" && previous.name === "retry"
    && previous.lifecycle?.status === "running"
    && previous.payload.turnId === String(event.data.turn_id)
}
function retryEventRowId(owner: string, run: string, event: unknown): string | null {
  if (object(event) && event.source === "sessions_v2" && event.type === "request_retry_attempt_failed"
    && object(event.data) && (typeof event.data.origin_turn_id === "bigint"
      || typeof event.data.origin_turn_id === "number"))
    return retryRowId(owner, run, String(event.data.origin_turn_id))
  const parsed = parseRetryEvent(event)
  return parsed ? retryRowId(owner, run, parsed.originTurnId) : null
}

/** Native proof that a retried Request failed before the next one began.
 * The event cannot increment the displayed attempt: only retry-start does. */
function retryAttemptFailureRow(owner: string, run: string, event: {
  source: string; type: string; data: unknown; timestamp_ms?: number | bigint
}, previous?: ChatRenderItem): RetryRow | null {
  if (event.source !== "sessions_v2" || event.type !== "request_retry_attempt_failed") return null
  if (!object(event.data)) throw error("retry", "Missing native retry failure data")
  const { turn_id, origin_turn_id, attempt, maximum, error: original } = event.data
  const validTurn = (turn: unknown): turn is number | bigint =>
    typeof turn === "bigint" && turn > 0n
      || typeof turn === "number" && Number.isSafeInteger(turn) && turn > 0
  const at = Number(event.timestamp_ms)
  if (!validTurn(turn_id) || !validTurn(origin_turn_id)
    || typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 1
    || typeof maximum !== "number" || !Number.isSafeInteger(maximum)
    || maximum < 2 || maximum > 100 || attempt >= maximum
    || !Number.isSafeInteger(at) || at < 0
    || !object(original) || typeof original.message !== "string" || !Array.isArray(original.causes))
    throw error("retry", "Invalid native retry failure proof")
  const existing = previous?.type === "tool" && previous.name === "retry" ? previous : null
  if (existing?.lifecycle?.status === "completed" || existing?.lifecycle?.status === "failed"
    || existing && typeof existing.payload.attempt === "number" && existing.payload.attempt > attempt)
    return null
  const count = existing && typeof existing.payload.attempt === "number" ? existing.payload.attempt : 0
  return { id: retryRowId(owner, run, String(origin_turn_id)), type: "tool", name: "retry",
    payload: { status: "running", attempt: count, maximum,
      turnId: existing && typeof existing.payload.turnId === "string"
        ? existing.payload.turnId : String(turn_id),
      ...(existing && typeof existing.payload.upcomingAttempt === "number"
        && typeof existing.payload.waitUntilMs === "number"
        ? { upcomingAttempt: existing.payload.upcomingAttempt, waitUntilMs: existing.payload.waitUntilMs } : {}),
      lastFailedAttempt: attempt },
    lifecycle: { status: "running", startedAtMs: existing?.lifecycle?.startedAtMs ?? at } }
}

/** Session backoff is a distinct Host event, NEVER a native retry-start. It is
 * dispatched and persisted before projection just like native Session events. */
function retryWaitingRow(owner: string, run: string, event: {
  source: string; type: string; data: unknown; timestamp_ms?: number | bigint
}, previous?: ChatRenderItem): RetryRow | null {
  if (event.source !== "chat_workspace" || event.type !== "retry_waiting") return null
  if (!object(event.data)) throw error("retry", "Missing retry_waiting data")
  const { upcoming_attempt, maximum, failed_turn_id, origin_turn_id, wait_until_ms } = event.data
  const now = Number(event.timestamp_ms)
  if (!Number.isSafeInteger(now) || now < 0
    || typeof upcoming_attempt !== "number" || !Number.isSafeInteger(upcoming_attempt)
    || typeof maximum !== "number" || !Number.isSafeInteger(maximum)
    || upcoming_attempt < 1 || upcoming_attempt > maximum || maximum > 100
    || typeof failed_turn_id !== "string" || !/^[1-9]\d*$/.test(failed_turn_id)
    || typeof origin_turn_id !== "string" || !/^[1-9]\d*$/.test(origin_turn_id)
    || typeof wait_until_ms !== "number" || !Number.isSafeInteger(wait_until_ms)
    || wait_until_ms < now)
    throw error("retry", "Invalid retry_waiting event")
  const count = previous?.type === "tool" && previous.name === "retry"
    && typeof previous.payload.attempt === "number" ? previous.payload.attempt : 0
  // Delivery of native events can lag the coordinator's next backoff notice.
  // Never fabricate the missing starts; hold their actual count until EventPort
  // catches up, and preserve this deadline through earlier native starts.
  if (count >= upcoming_attempt) return null
  return { id: retryRowId(owner, run, origin_turn_id), type: "tool", name: "retry",
    payload: { status: "running", attempt: count, maximum,
      turnId: failed_turn_id, waitUntilMs: wait_until_ms, upcomingAttempt: upcoming_attempt,
      ...(previous?.type === "tool" && previous.name === "retry"
        && typeof previous.payload.lastFailedAttempt === "number"
        ? { lastFailedAttempt: previous.payload.lastFailedAttempt } : {}) },
    lifecycle: { status: "running", startedAtMs: previous?.type === "tool"
      && previous.name === "retry" ? previous.lifecycle?.startedAtMs ?? now : now } }
}

/** The Host may settle an optimistic waiting row when Cancel wins the race
 * before native retry starts. This durable receipt is display-only. */
function retrySettledRow(owner: string, run: string, event: {
  source: string; type: string; data: unknown
}): ChatRenderItem | null {
  if (event.source !== "chat_workspace" || event.type !== "retry_display_settled"
    || !object(event.data) || !isRenderItem(event.data.row)) return null
  const row = event.data.row
  if (row.type !== "tool" || row.name !== "retry"
    || !row.id?.startsWith(`retry:${owner}:${run}:`)
    || !object(row.payload) || !["completed", "failed"].includes(String(row.payload.status)))
    throw error("retry", "Invalid retry_display_settled row")
  return row
}

/** A single Session-control handle survives every retry attempt. */
function pendingRetryRow(owner: string, run: string,
  upcomingAttempt: number, maximum: number, failedTurnId: string,
  originTurnId: string, previous?: ChatRenderItem, waitMs?: number, nowMs = Date.now()): RetryRow {
  // A waiting timer is not native proof. Only request_retry_started can advance
  // the count, even when backoff has reached the configured maximum.
  const nativeStarted = previous?.type === "tool" && previous.name === "retry"
    && typeof previous.payload.attempt === "number" ? previous.payload.attempt : 0
  if (!Number.isSafeInteger(upcomingAttempt) || upcomingAttempt < 1
    || upcomingAttempt > maximum || nativeStarted > upcomingAttempt - 1)
    throw error("retry", "Invalid pending retry attempt")
  return { id: retryRowId(owner, run, originTurnId), type: "tool", name: "retry",
    payload: { status: "running", attempt: nativeStarted, maximum, turnId: failedTurnId,
      ...(waitMs === undefined ? {} : { waitUntilMs: nowMs + waitMs, upcomingAttempt }),
      ...(previous?.type === "tool" && previous.name === "retry"
        && typeof previous.payload.lastFailedAttempt === "number"
        ? { lastFailedAttempt: previous.payload.lastFailedAttempt } : {}) },
    lifecycle: { status: "running", startedAtMs: previous?.type === "tool"
      && previous.name === "retry" ? previous.lifecycle?.startedAtMs ?? Date.now() : Date.now() } }
}

/** Native event-order projection; only the matching turn may complete its row. */
function retryRow(owner: string, run: string, event: {
  source: string; type: string; data: unknown; timestamp_ms?: number | bigint
}, previous?: ChatRenderItem): RetryRow | null {
  const update = parseRetryEvent(event)
  if (!update) return null
  const existing = previous?.type === "tool" && previous.name === "retry" ? previous : null
  if (update.kind === "finished" && (!existing || existing.payload.turnId !== update.turnId)) return null
  if (update.kind === "failed" && !existing) return null
  const at = Number(event.timestamp_ms)
  if (!Number.isSafeInteger(at) || at < 0) throw error("retry", "Invalid Retry timestamp")
  const status = update.kind === "finished" ? "completed" : update.kind === "failed" ? "failed" : "running"
  const upcomingAttempt = typeof existing?.payload.upcomingAttempt === "number"
    ? existing.payload.upcomingAttempt : undefined
  const waitUntilMs = typeof existing?.payload.waitUntilMs === "number"
    ? existing.payload.waitUntilMs : undefined
  const waitingForLater = update.kind === "started" && upcomingAttempt !== undefined
    && waitUntilMs !== undefined && upcomingAttempt > update.attempt
  return { id: retryRowId(owner, run, update.originTurnId), type: "tool", name: "retry",
    // Native retry-start is the only authority for incrementing `attempt`.
    payload: { status,
      attempt: update.attempt,
      maximum: update.maximum,
      turnId: update.turnId,
      ...(waitingForLater ? { upcomingAttempt, waitUntilMs } : {}),
      ...(typeof existing?.payload.lastFailedAttempt === "number"
        ? { lastFailedAttempt: existing.payload.lastFailedAttempt } : {}) },
    lifecycle: { status, startedAtMs: existing?.lifecycle?.startedAtMs ?? at,
      ...(status !== "running" ? { finishedAtMs: at } : {}) } }
}

/** Session-owned start/finish are visible immediately. Summary provider output
 * remains gated until model proof, so its later replay must not reopen a row. */
function summaryRow(owner: string, run: string, event: {
  source?: unknown; type?: unknown; data?: unknown; timestamp_ms?: unknown;
  references?: unknown
}, previous?: ChatRenderItem): Extract<ChatRenderItem, { type: "tool" }> | null {
  const native = event.source === "sessions_v2" && (event.type === "summary_started"
    || event.type === "summary_finished" || event.type === "summary_failed")
  const provider = event.source === "provider"
    && (event.type === "started" || event.type === "summary_snapshot")
  if ((!native && !provider) || !object(event.data) || event.data.phase !== "summary") return null
  const reference: unknown = Array.isArray(event.references)
    ? event.references.find((ref: unknown) => object(ref) && ref.type === "stream_id") : undefined
  if (!object(reference) || typeof reference.value !== "string" || !reference.value)
    throw error("summary", "Summary event has no native stream_id")
  const at = Number(event.timestamp_ms)
  if (!Number.isSafeInteger(at) || at < 0) throw error("summary", "Invalid Summary timestamp")
  const id = `summary:${owner}:${run}:${reference.value}`
  if (provider && previous?.type === "tool" && previous.name === "summary"
    && previous.lifecycle?.status !== "running") return null
  const status = event.type === "summary_failed" ? "failed"
    : event.type === "summary_finished" || event.type === "summary_snapshot" ? "completed" : "running"
  const nativeStart = event.data.started_at_ms
  const nativeDuration = event.data.duration_ms
  const validStart = typeof nativeStart === "number" && Number.isSafeInteger(nativeStart)
    && nativeStart >= 0 && nativeStart <= at ? nativeStart : null
  const validDuration = typeof nativeDuration === "number" && Number.isSafeInteger(nativeDuration)
    && nativeDuration >= 0 && nativeDuration <= at ? nativeDuration : null
  const startedAtMs = status === "completed" && validDuration !== null ? at - validDuration
    : previous?.id === id && previous.type === "tool"
      ? previous.lifecycle?.startedAtMs ?? validStart ?? at : validStart ?? at
  return { id, type: "tool", name: "summary", payload: { status },
    lifecycle: { status, startedAtMs, ...(status !== "running" ? { finishedAtMs: at } : {}) } }
}

/** Durable history projection; identical IDs to the live producer. No UI diff. */
function projectHistory(owner: string, events: readonly unknown[], tools: readonly {id:string}[], document: unknown): ChatRenderItem[] {
  const parser = createToolStatusParser(document)
  const toolRows = new Map(tools.map(row => [row.id, row]))
  const rows = new Map<string, ChatRenderItem>()
  const retractedRuns = new Set<string>()
  for (const event of events) {
    if (!object(event) || !object(event.data) || !Array.isArray(event.references)) continue
    const references = event.references
    const ref = (type: string) => {
      const item: unknown = references.find((r: unknown) => object(r) && r.type === type)
      return object(item) && typeof item.value === "string" ? item.value : undefined
    }
    const run = ref("desktop_run_id") ?? "legacy-history", stream = ref("stream_id")
    let row: ChatRenderItem | undefined
    if (event.type === "user_message"
      && event.data.user_message_failed === true
      && event.data.user_message_failure_stage === "before_request") {
      if (run !== "legacy-history" && event.data.input_id === run)
        retractedRuns.add(run)
      continue
    }
    if (retractedRuns.has(run)) continue
    if (event.type === "user_message"
      && !(event.data.user_message_failed === true
        && event.data.user_message_failure_stage === "before_request")
      && typeof event.data.content === "string") {
      const inputId = typeof event.data.input_id === "string" ? event.data.input_id : `db:${String(event.row_position)}`
      const timestamp = Number(event.timestamp_ms)
      if (!Number.isSafeInteger(timestamp) || timestamp < 0)
        throw error("history", "Invalid user message timestamp")
      const submitted = event.data.send_started_at_ms
      const startedAt = typeof submitted === "number" && Number.isSafeInteger(submitted)
        && submitted >= 0 && submitted <= timestamp ? submitted : timestamp
      row = { id: userRowId(owner, inputId), type: "user", content: event.data.content, inputId, timestampMs: startedAt,
        ...(run !== "legacy-history" && run !== inputId ? { sendId: run } : {}),
        ...(Array.isArray(event.data.images) ? { images: event.data.images } : {}) }
    }
    if (event.source === "chat_workspace" && event.type === "first_ai_row_started"
      && run !== "legacy-history" && typeof event.data.row_id === "string"
      && typeof event.data.row_type === "string") {
      const user = rows.get(userRowId(owner, run))
      const started = Number(event.timestamp_ms)
      if (user?.type === "user" && user.inputId === run && Number.isSafeInteger(started) && started >= 0) {
        rows.set(user.id!, { ...user, firstAiRowAtMs: started })
        const ended = user.sessionEndedAtMs
        if (typeof ended === "number" && Number.isSafeInteger(ended) && ended >= started)
          row = { id: sessionDurationRowId(owner, run), type: "session_duration",
            sendId: run, firstAiRowAtMs: started, sessionEndedAtMs: ended,
            sendStartedAtMs: typeof user.timestampMs === "number" && user.timestampMs <= ended
              ? user.timestampMs : started }
      }
    }
    if (event.source === "sessions_v2" && run !== "legacy-history"
      && ["session_finished", "session_failed", "cancel_finished"].includes(String(event.type))) {
      const user = rows.get(userRowId(owner, run))
      const started = user?.type === "user" ? user.firstAiRowAtMs : undefined
      const ended = Number(event.timestamp_ms)
      if (user?.type === "user" && started === undefined
        && Number.isSafeInteger(ended) && ended >= 0)
        rows.set(user.id!, { ...user, sessionEndedAtMs: user.sessionEndedAtMs ?? ended })
      const sendStarted = user?.type === "user" && typeof user.timestampMs === "number"
        && user.timestampMs <= ended ? user.timestampMs : undefined
      const first = typeof started === "number" && Number.isSafeInteger(started)
        && started >= 0 && ended >= started ? started : sendStarted
      if (first !== undefined && Number.isSafeInteger(ended) && user?.type === "user")
        row = { id: sessionDurationRowId(owner, run), type: "session_duration",
          sendId: run, firstAiRowAtMs: first, sessionEndedAtMs: ended,
          ...(sendStarted === undefined ? {} : { sendStartedAtMs: sendStarted }) }
    }
    if (event.type === "generated_image") row = generatedImageRow(owner, run, event) ?? undefined
    if (event.source === "chat_workspace"
      && (event.type === "file_changes" || event.type === "file_undo_update")
      && isRenderItem(event.data.row) && event.data.row.type === "file_changes"
      && event.data.row.conversationId === owner
      && event.data.row.id === `file-changes:${owner}:${event.data.row.sendId}`)
      row = event.data.row
    if (event.source === "provider" && stream && event.data.phase === "request") {
      if (event.type === "content_snapshot" && typeof event.data.content === "string")
        row = { id: textRowId(owner, run, stream, "content"), type: "reply", content: event.data.content, streamId: stream }
      if (event.type === "reasoning_snapshot" && typeof event.data.reasoning === "string")
        row = { id: textRowId(owner, run, stream, "reasoning"), type: "thinking", content: event.data.reasoning, streamId: stream }
    }
    const summary = summaryRow(owner, run, event)
    if (summary) row = summaryRow(owner, run, event, rows.get(summary.id!)) ?? undefined
    const settled = retrySettledRow(owner, run, event as { source: string; type: string; data: unknown })
    if (settled) row = settled
    if (event.source === "chat_workspace" && event.type === "retry_waiting") {
      const origin = object(event.data) ? event.data.origin_turn_id : undefined
      const previous = typeof origin === "string" ? rows.get(retryRowId(owner, run, origin)) : undefined
      const waiting = retryWaitingRow(owner, run, event as {
        source: string; type: string; data: unknown; timestamp_ms?: number | bigint
      }, previous)
      if (waiting) row = waiting
    }
    if (typeof event.source === "string" && typeof event.type === "string") {
      const retryEvent = { source: event.source, type: event.type,
        data: event.data, timestamp_ms: typeof event.timestamp_ms === "bigint"
          || typeof event.timestamp_ms === "number" ? event.timestamp_ms : undefined }
      const retryId = retryEventRowId(owner, run, retryEvent)
      const retry = retryId ? retryAttemptFailureRow(owner, run, retryEvent, rows.get(retryId))
        ?? retryRow(owner, run, retryEvent, rows.get(retryId)) : null
      if (retry) row = retry
    }
    const parsed = parser.parse(event)
    if (parsed?.kind === "snapshot") {
      const projected = toolRows.get(toolRowId(owner, run, parsed.turnId, parsed.callId))
      if (projected) {
        if (!isRenderItem(projected)) throw error("history", "Tool parser returned an invalid render row")
        row = projected
      }
    }
    if (typeof event.source === "string" && typeof event.type === "string") {
      const cancel = cancelRow(owner, run, { source: event.source, type: event.type,
        data: event.data, timestamp_ms: typeof event.timestamp_ms === "number"
          || typeof event.timestamp_ms === "bigint" ? event.timestamp_ms : undefined })
      if (cancel) {
        const existing = rows.get(cancel.id!)
        if (existing?.type === "tool" && existing.lifecycle)
          cancel.lifecycle!.startedAtMs = existing.lifecycle.startedAtMs
        row = cancel
      }
    }
    if (row?.id) rows.set(row.id, row.type === "file_changes" || run === "legacy-history"
      ? row : { ...row, sendId: run })
  }
  return [...rows.values()]
}

return {displayPayloadTypes,isDisplayTool,isDisplayEvent,createDisplayProjection,
  cancelRowId,pendingCancelRow,cancelRow,retryRowId,retryModelConfirmed,retryEventRowId,
  retryAttemptFailureRow,retryWaitingRow,retrySettledRow,pendingRetryRow,retryRow,summaryRow,projectHistory}
}
