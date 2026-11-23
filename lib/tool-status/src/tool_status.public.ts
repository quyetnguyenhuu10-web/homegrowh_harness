import { isToolFailure as is_hh_error, captureJsonFailure as normalize_error } from "./json_failure.js";
import type { ObjectValue, ToolFailure, ResultView, McpOrigin, ToolSnapshot, ToolResult, Projection, NativeCommand, LifecycleRow, LifecycleEvent } from "./tool_status.contract.js";

import type { RetryEvent } from "./retry.contract.js";
/** Session-owned retry lifecycle is parsed independently of tool snapshots.
 * This is one public Tool Status event DSL, not a separate Public orchestration
 * unit; the former retry.public module had exactly this one consumer. */
export function parseRetryEvent(event: unknown): RetryEvent | null {
  if (!retryRecord(event) || event.source !== "sessions_v2" || !retryRecord(event.data)) return null
  const kind = event.type
  if (kind !== "request_retry_started" && kind !== "request_retry_exhausted"
    && kind !== "request_retry_failed" && kind !== "request_retry_finished") return null
  const id = retryTurn(event.data.turn_id)
  const origin = retryTurn(event.data.origin_turn_id)
  if (!id || !origin) throw new TypeError("Retry native event requires turn_id and origin_turn_id")
  const { attempt, maximum } = event.data
  if (!retryPositive(attempt) || !retryPositive(maximum) || attempt > maximum || maximum > 100)
    throw new TypeError("Retry native event has invalid attempt/maximum")
  return { kind: kind === "request_retry_started" ? "started"
    : kind === "request_retry_finished" ? "finished" : "failed",
    turnId: id, originTurnId: origin, attempt, maximum }
}
const retryRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const retryPositive = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0
const retryTurn = (value: unknown): string | null =>
  (typeof value === "bigint" && value > 0n || retryPositive(value)) ? String(value) : null
/** Pure interpreter of the deployed JSON DSL. No Session, DB, UI or transport owner. */
export type { RetryEvent } from "./retry.contract.js";
/** Pure interpreter of the deployed JSON DSL. No Session, DB, UI or transport owner. */
export type { ObjectValue } from "./tool_status.contract.js";
export type { ToolFailure } from "./tool_status.contract.js";
export type { ResultView } from "./tool_status.contract.js";
export type { McpOrigin } from "./tool_status.contract.js";
export type { ToolSnapshot } from "./tool_status.contract.js";
export type { ToolResult } from "./tool_status.contract.js";
export type { Projection } from "./tool_status.contract.js";
export type { NativeCommand } from "./tool_status.contract.js";
export type { LifecycleRow } from "./tool_status.contract.js";
export type { LifecycleEvent } from "./tool_status.contract.js";

const has = (o: ObjectValue, key: string) => Object.prototype.hasOwnProperty.call(o, key)
export const object = (v: unknown): v is ObjectValue => typeof v === "object" && v !== null && !Array.isArray(v)
function fail(message: string, data: unknown[] = [], causes: ToolFailure[] = []): never {
  throw { source: "desktop_tool_status", operation: "parse", type: "protocol_error", message, data, causes } satisfies ToolFailure
}
function decodeJson(raw: string, message: string): unknown {
  try { return JSON.parse(raw) as unknown }
  catch (cause) {
    const failure = normalize_error(cause, { source: "desktop_tool_status", operation: "JSON.parse" })
    fail(message, [], [is_hh_error(cause) ? cause : { ...failure,
      type: cause instanceof SyntaxError ? "syntax_error" : failure.type,
      data: [{ api: "JSON.parse", payload: raw }, ...failure.data],
    }])
  }
}
function obj(v: unknown): ObjectValue { if (!object(v)) fail("Expected an object"); return v }
function path(v: unknown): (string | number)[] {
  if (!Array.isArray(v) || !v.every(x => typeof x === "string" && x.length > 0 || Number.isSafeInteger(x) && x >= 0)) fail("Invalid static JSON path")
  return v as (string | number)[]
}
export function getAt(v: unknown, steps: readonly (string | number)[]): unknown {
  let current = v
  for (const key of steps) {
    if (!(object(current) || Array.isArray(current)) || !Object.prototype.hasOwnProperty.call(current, key)) return undefined
    current = (current as ObjectValue)[key]
  }
  return current
}
export function uint64(value: unknown): string {
  if (!(typeof value === "bigint" || typeof value === "number" && Number.isSafeInteger(value)
    || typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value))) fail("Invalid uint64 identity", [value])
  const n = BigInt(value as string | number | bigint)
  if (n < 0n || n > 18446744073709551615n) fail("uint64 identity out of range", [String(value)])
  return n.toString()
}
function valid(value: unknown, type: string, values?: unknown): boolean {
  if (value === undefined || value === null) return type === "object_or_null" && value === null
  switch (type) {
    case "string": return typeof value === "string"
    case "nonempty_string": return typeof value === "string" && value.length > 0
    case "boolean": return typeof value === "boolean"
    case "integer": return typeof value === "number" && Number.isSafeInteger(value)
    case "nonnegative_integer": return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    case "positive_integer": return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    case "uint64": try { uint64(value); return true } catch { return false }
    case "object": case "object_or_null": return object(value)
    case "array": return Array.isArray(value)
    case "string_or_integer": return typeof value === "string" || typeof value === "number" && Number.isSafeInteger(value)
    case "string_or_string_array": return typeof value === "string" || Array.isArray(value) && value.every(x => typeof x === "string")
    case "enum": return Array.isArray(values) && values.includes(value)
    case "base64": return typeof value === "string" && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
    default: fail("Unknown selector type", [type])
  }
}
const types = new Set(["string", "nonempty_string", "boolean", "integer", "nonnegative_integer", "positive_integer", "uint64", "object", "object_or_null", "array", "string_or_integer", "string_or_string_array", "enum", "base64"])
const sources = new Set(["arguments", "value", "result", "tool_name", "item", "terminal_history", "origin"])
const transforms = new Set(["to_string", "ensure_string_array", "computer_target_label", "computer_action_label"])
function condition(raw: unknown, context: ObjectValue): boolean {
  const rule = obj(raw)
  const selected = getAt(context[String(rule.from)], path(rule.path))
  return has(rule, "equals") ? JSON.stringify(selected) === JSON.stringify(rule.equals) : selected !== undefined
}
function validateCondition(raw: unknown): void {
  const r = obj(raw)
  if (!sources.has(String(r.from)) || has(r, "equals") === has(r, "exists") || has(r, "exists") && r.exists !== true) fail("Invalid condition")
  path(r.path)
}
function validateExpression(raw: unknown, depth = 64): void {
  if (!depth) fail("Expression nesting exceeds 64")
  const r = obj(raw)
  if (["literal", "object", "array", "choose", "from"].filter(k => has(r, k)).length !== 1) fail("Expression requires exactly one primary form")
  if (has(r, "when")) { validateCondition(r.when); if (!has(r, "otherwise")) fail("Guard needs otherwise") }
  if (has(r, "object")) for (const child of Object.values(obj(r.object))) validateExpression(child, depth - 1)
  if (has(r, "array")) { validateExpression(r.array, depth - 1); validateExpression(r.item, depth - 1) }
  if (has(r, "choose")) { const c = obj(r.choose); validateCondition(c.when); validateExpression(c.then, depth - 1); validateExpression(c.else, depth - 1) }
  if (!has(r, "from")) return
  if (!sources.has(String(r.from)) || !types.has(String(r.type)) || has(r, "path") === has(r, "paths")) fail("Invalid selector")
  const paths = has(r, "path") ? [r.path] : r.paths
  if (!Array.isArray(paths) || !paths.length) fail("Selector needs paths")
  paths.forEach(path)
  if (has(r, "transform") && !transforms.has(String(r.transform))) fail("Unknown transform")
  if (has(r, "decode") && r.decode !== "json_if_string") fail("Unknown decoder")
  if (r.required && r.optional) fail("Contradictory selector flags")
  if (has(r, "default") && !(r.default === null && r.nullable) && !valid(r.default, String(r.type), r.values)) fail("Default violates selector type")
  if (r.from === "terminal_history" && r.deferred !== true) fail("Terminal history must be deferred")
}
function transform(value: unknown, name: unknown, context: ObjectValue): unknown {
  switch (name) {
    case undefined: return value
    case "to_string": return String(value)
    case "ensure_string_array": return typeof value === "string" ? value ? [value] : [] : value
    case "computer_action_label": return String(context.tool_name)
    case "computer_target_label": {
      const a = obj(value)
      if (object(a.element)) return typeof a.element.name === "string" && a.element.name ? a.element.name
        : typeof a.element.automation_id === "string" && a.element.automation_id ? a.element.automation_id : "element"
      if (a.element !== undefined) return `element ${String(a.element)}`
      const point = object(a.point) ? a.point : a
      return point.x !== undefined && point.y !== undefined ? `${String(point.x)}, ${String(point.y)}` : String(a.window ?? "")
    }
    default: fail("Unknown transform", [name])
  }
}
function evaluate(raw: unknown, context: ObjectValue, depth = 64): unknown {
  if (!depth) fail("Expression nesting exceeds 64")
  const r = obj(raw)
  if (has(r, "when") && !condition(r.when, context)) return r.otherwise
  if (has(r, "literal")) return r.literal
  if (has(r, "object")) return Object.fromEntries(Object.entries(obj(r.object)).flatMap(([k, v]) => {
    const value = evaluate(v, context, depth - 1); return value === undefined ? [] : [[k, value]]
  }))
  if (has(r, "choose")) { const c = obj(r.choose); return evaluate(condition(c.when, context) ? c.then : c.else, context, depth - 1) }
  if (has(r, "array")) {
    const values = evaluate(r.array, context, depth - 1)
    if (!Array.isArray(values)) fail("Array expression did not select an array")
    return values.map(item => evaluate(r.item, { ...context, item }, depth - 1))
  }
  if (r.deferred && context.terminal_history === undefined) return undefined
  const paths = (has(r, "path") ? [r.path] : r.paths) as unknown[]
  let selected: unknown
  for (const steps of paths) {
    let value = getAt(context[String(r.from)], path(steps))
    if (r.decode === "json_if_string" && typeof value === "string") {
      value = decodeJson(value, "Invalid JSON in projected field")
    }
    if (value === null && r.nullable) { selected = value; break }
    if (value !== undefined && value !== null) value = transform(value, r.transform, context)
    if (valid(value, String(r.type), r.values)) { selected = value; break }
  }
  if (selected === undefined && has(r, "default")) selected = r.default
  if (selected === undefined) { if (r.required) fail("Missing required typed field"); return undefined }
  return selected
}
function textContent(content: unknown): string {
  if (typeof content === "string") return content
  if (Array.isArray(content)) for (const part of content) if (object(part) && part.type === "input_text" && typeof part.text === "string") return part.text
  fail("Tool result has no input_text content")
}
function unwrapResult(content: unknown, envelopes: ObjectValue[]): ResultView {
  const text = textContent(content)
  let decoded: unknown
  try { decoded = JSON.parse(text) as unknown } catch { decoded = text }
  const failure = (error: unknown): ResultView => ({ success: false, value: null, error: error ?? null,
    failureMessage: object(error) && typeof error.message === "string" ? error.message : "Tool failed" })
  const success = (value: unknown): ResultView => ({ success: true, value, error: null, failureMessage: "" })
  // A results[] envelope belongs to the tool transport. Once decoded, the
  // tool's value is domain data (Web Search also legitimately has results[]).
  const unwrap = (value: unknown, depth: number, allowResultsEnvelope: boolean): ResultView => {
    if (!depth) fail("Result envelope nesting exceeds 32")
    if (value === null) return success(null)
    for (const rule of envelopes) {
      if (!allowResultsEnvelope && rule.policy === "any_failure_else_first_nonnull_object_value") continue
      const when = obj(rule.when)
      if (!valid(when.path ? getAt(value, path(when.path)) : value, String(when.type))) continue
      if (rule.policy === "direct_object_is_success" || rule.policy === "direct_array_is_success") return success(value)
      if (rule.policy === "text_as_output") return success({ output: value })
      if (rule.policy === "value_error_pair") {
        const resultValue = getAt(value, path(rule.value)), resultError = getAt(value, path(rule.error))
        if (resultValue === undefined) continue
        return resultError !== null ? failure(resultError) : unwrap(resultValue, depth - 1, false)
      }
      const entries = rule.policy === "single_record" ? [value] : getAt(value, path(rule.entries))
      if (!Array.isArray(entries)) fail("Malformed result entries")
      const ok = path(rule.success), valuePath = path(rule.value), errorPath = path(rule.error)
      if (!entries.every(e => object(e) && typeof getAt(e, ok) === "boolean")) fail("Malformed results envelope")
      const failed = entries.find(e => getAt(e, ok) === false)
      if (failed !== undefined) return failure(getAt(failed, errorPath))
      const found = entries.map(e => getAt(e, valuePath)).find(object)
      const selected = found ?? (rule.allowArrays === true ? entries.map(e => getAt(e, valuePath)).find(Array.isArray) : undefined)
      return selected === undefined ? success(null) : unwrap(selected, depth - 1, false)
    }
    fail("No result envelope rule matched")
  }
  if (decoded === null) fail("Decoded result must be an object or text")
  return unwrap(decoded, 32, true)
}
function hasValueDependency(raw: unknown): boolean {
  if (!object(raw)) return false
  if (raw.from === "value" || raw.from === "result" || raw.from === "terminal_history") return true
  return Object.values(raw).some(v => Array.isArray(v) ? v.some(hasValueDependency) : hasValueDependency(v))
}
export function createToolStatusParser(input: unknown) {
  // Configuration is snapshotted once; mutation by the caller cannot change a running parser.
  let encoded: string | undefined
  try { encoded = JSON.stringify(input) }
  catch (cause) { fail("DSL is not a JSON document", [{ api: "JSON.stringify" }], [normalize_error(cause, {
    source: "desktop_tool_status", operation: "JSON.stringify",
  })]) }
  if (encoded === undefined) fail("DSL is not a JSON document")
  const document = obj(decodeJson(encoded, "Invalid DSL JSON"))
  if (document.version !== 1 || obj(document.input).format !== "sessions_v2_eventport") fail("Unsupported tool DSL version or input")
  const tools = obj(document.tools), templates = obj(document.templates), events = obj(document.events)
  const batch = obj(document.executeBatch)
  if (batch.providerTool !== "Execute" || batch.presentation !== "original_tool_renderer"
    || batch.providerPairing !== "one_parent_call_and_result"
    || JSON.stringify(batch.childEvents) !== JSON.stringify(["tool_batch_snapshot", "tool_batch_result"]))
    fail("Unsupported Execute event projection")
  path(batch.parentCallId); path(batch.childId)
  path(batch.parentResultName)
  const dynamicMcp = obj(obj(document.dynamicTools).mcp)
  if (dynamicMcp.renderer !== "mcp" || dynamicMcp.lifecycle !== "ordinary")
    fail("Invalid dynamic MCP renderer")
  Object.values(obj(dynamicMcp.fields)).forEach(v => validateExpression(v))
  for (const [name, raw] of Object.entries(tools)) {
    const r = obj(raw)
    if (typeof r.renderer !== "string" || !r.renderer || !["ordinary", "terminal_command"].includes(String(r.lifecycle))) fail("Invalid tool definition", [name])
    if ((name === "TerminalRun" || name === "TerminalWrite") !== (r.lifecycle === "terminal_command")) fail("Invalid terminal lifecycle", [name])
    if (r.extends !== undefined && !has(templates, String(r.extends))) fail("Unknown template")
    Object.values({ ...(r.extends ? obj(templates[String(r.extends)]) : {}), ...(r.fields ? obj(r.fields) : {}) }).forEach(v => validateExpression(v))
  }
  const snapshotRule = obj(events.snapshot), resultRule = obj(events.result)
  const imageRule = resultRule.image === undefined ? undefined : obj(resultRule.image)
  if (imageRule) {
    path(imageRule.content_path); path(imageRule.path)
    const group = path(imageRule.group), when = obj(imageRule.when_group)
    if (group.at(-1) !== "*" || group.filter(step => step === "*").length !== 1
      || imageRule.type !== "nonempty_string" || imageRule.select !== "all") fail("Invalid image selector")
    path(when.path)
    if (!has(when, "equals")) fail("Image selector requires a matching media type")
  }
  const withImage = (content: unknown, result: ResultView): ResultView => {
    if (!imageRule || !result.success) return result
    const group = path(imageRule.group), parts = getAt(content, group.slice(0, -1))
    if (!Array.isArray(parts)) return result
    const when = obj(imageRule.when_group)
    const images: { src: string }[] = []
    for (const part of parts) if (getAt(part, path(when.path)) === when.equals) {
      const src = getAt(part, path(imageRule.path))
      if (src === undefined || src === null || src === "") continue
      if (typeof src !== "string") fail("Image source must be a string")
      images.push({ src })
    }
    return images.length ? { ...result, imageSrc: images[0].src, images } : result
  }
  if (obj(document.input).vendor !== "*" || obj(document.input).endpoint !== "*") fail("Provider wire rules belong to native model protocol")
  for (const rule of [snapshotRule, resultRule]) {
    const match = obj(rule.match)
    if (match.source !== "sessions_v2" || typeof match.type !== "string") fail("Invalid canonical event match")
    for (const field of Object.values(obj(rule.identity))) path(obj(field).path)
  }
  path(obj(snapshotRule.arguments).path); path(obj(snapshotRule.ready).path)
  for (const rule of [snapshotRule, resultRule]) {
    const origin = obj(rule.origin)
    if (origin.kind !== "mcp") fail("Unsupported tool origin discriminator")
    path(origin.path)
  }
  const eventOrigin = (rule: ObjectValue, event: ObjectValue): McpOrigin | undefined => {
    const raw = getAt(event, path(obj(rule.origin).path))
    if (raw === undefined) return undefined
    if (!object(raw) || raw.kind !== "mcp" || typeof raw.tool_name !== "string" || !raw.tool_name)
      fail("Invalid MCP event origin")
    if (raw.role === "manager") {
      if (raw.tool_name !== "ListMcp" && raw.tool_name !== "LoadMcp"
        || raw.server_id !== undefined || raw.generation !== undefined)
        fail("Invalid MCP manager identity")
      return { kind: "mcp", role: "manager", tool_name: raw.tool_name }
    }
    if (typeof raw.server_id !== "string" || !raw.server_id
      || typeof raw.server_name !== "string" || !raw.server_name
      || typeof raw.generation !== "string" || !raw.generation || raw.role !== undefined)
      fail("Incomplete MCP server identity")
    return { kind: "mcp", server_id: raw.server_id, server_name: raw.server_name,
      generation: raw.generation, tool_name: raw.tool_name }
  }
  if (obj(snapshotRule.arguments).decode !== "json_object_or_object" || snapshotRule.start !== "ready_and_valid_tool_arguments"
    || resultRule.require !== "callId_equals_toolCallId" || obj(resultRule.content).decode !== "json_object_or_text") fail("Unsupported event semantics")
  const envelopeRules = resultRule.envelopes
  if (!Array.isArray(envelopeRules) || !envelopeRules.length) fail("Result envelope rules are required")
  const envelopes = envelopeRules.map(obj)
  for (const envelope of envelopes) {
    const when = obj(envelope.when)
    if (!types.has(String(when.type))) fail("Unknown envelope predicate")
    if (when.path) path(when.path)
    if (!["any_failure_else_first_nonnull_object_value", "single_record", "value_error_pair", "direct_object_is_success", "direct_array_is_success", "text_as_output"].includes(String(envelope.policy))) fail("Unknown envelope policy")
    if (has(envelope, "allowArrays") && typeof envelope.allowArrays !== "boolean") fail("allowArrays must be boolean")
    if (envelope.policy === "any_failure_else_first_nonnull_object_value") path(envelope.entries)
    if (["any_failure_else_first_nonnull_object_value", "single_record", "value_error_pair"].includes(String(envelope.policy))) { path(envelope.value); path(envelope.error) }
    if (["any_failure_else_first_nonnull_object_value", "single_record"].includes(String(envelope.policy))) path(envelope.success)
  }
  const matching = (r: ObjectValue, event: ObjectValue) => { const m = obj(r.match);
    return event.source === m.source && (event.type === m.type
      || Array.isArray(m.additionalTypes) && m.additionalTypes.includes(event.type)) }
  const id = (r: ObjectValue, key: string, e: ObjectValue): unknown => getAt(e, path(obj(obj(r.identity)[key]).path))
  const projection = (name: string, args: ObjectValue, result?: ResultView, history?: ObjectValue,
    origin?: McpOrigin): Projection => {
    if (!has(tools, name) && !origin) fail("Unknown tool", [name])
    const r = origin ? dynamicMcp : obj(tools[name])
    const fields = { ...(r.extends ? obj(templates[String(r.extends)]) : {}), ...(r.fields ? obj(r.fields) : {}) }
    const context: ObjectValue = { arguments: args, value: result?.value ?? null, result: result ?? null,
      tool_name: name, terminal_history: history, origin: origin ?? null }
    const pending = document.pending === undefined ? {} : obj(document.pending)
    const payload: ObjectValue = {}
    for (const [key, rule] of Object.entries(fields)) {
      if (!result && hasValueDependency(rule)) { if (has(pending, key)) payload[key] = structuredClone(pending[key]); continue }
      const value = evaluate(rule, context)
      if (value !== undefined) Object.defineProperty(payload, key, { value, enumerable: true, writable: true, configurable: true })
    }
    return { renderer: String(r.renderer), lifecycle: r.lifecycle as Projection["lifecycle"], payload }
  }
  return {
    project: projection,
    hasTool: (name: string, origin?: McpOrigin) => has(tools, name) || origin?.kind === "mcp",
    normalize: (content: unknown) => withImage(content, unwrapResult(content, envelopes)),
    parse(event: unknown): ToolSnapshot | ToolResult | null {
      if (!object(event)) fail("Event must be an object")
      // New Execute snapshots with a validated statusMessage project presentation
      // metadata only. Previous saved reason metadata is read-only compatibility.
      // Legacy snapshots without a usable status are ignored
      // so old DB histories keep the original child-only rendering.
      // Children still use original tool_batch_* projection/identity.
      if (event.source === "sessions_v2" && event.type === "tool_snapshot"
        && getAt(event, ["data", "tool_call", "function", "name"]) === batch.providerTool) {
        const raw = getAt(event, ["data", "tool_call", "function", "arguments"])
        let args: unknown = raw
        if (typeof raw === "string") {
          try { args = JSON.parse(raw) as unknown } catch { return null }
        }
        const status = object(args) && typeof args.statusMessage === "string"
          ? args.statusMessage : object(args) ? args.reason : undefined
        if (typeof status !== "string" || !status.trim()
          || status.length > 500 || status.includes("\0")) return null
      }
      // Parent tool_result is the provider aggregate, not another child
      // result: never decode modelText or synthesize a completed tool row.
      // The UI metadata row has no spinner/terminal lifecycle.
      if (event.source === "sessions_v2" && event.type === "tool_result"
        && getAt(event, path(batch.parentResultName)) === batch.providerTool)
        return null
      const batchParent = getAt(event, path(batch.parentCallId))
      if (batchParent !== undefined) {
        const child = getAt(event, path(batch.childId))
        const identity = event.type === "tool_snapshot" || event.type === "tool_batch_snapshot"
          ? getAt(event, ["data", "tool_call", "id"])
          : getAt(event, ["data", "call_id"])
        if (typeof batchParent !== "string" || !batchParent
          || typeof child !== "string" || !child
          || typeof identity !== "string" || !identity.startsWith(`${batchParent}/child/`))
          fail("Execute child event has invalid identity")
      }
      if (matching(snapshotRule, event)) {
        const ready = getAt(event, path(obj(snapshotRule.ready).path))
        if (ready === false) return null
        if (ready !== true) fail("Snapshot ready flag is missing or invalid")
        const callId = id(snapshotRule, "callId", event), name = id(snapshotRule, "name", event)
        if (typeof callId !== "string" || !callId || typeof name !== "string" || !name) fail("Snapshot identity is missing")
        let args = getAt(event, path(obj(snapshotRule.arguments).path))
        if (typeof args === "string") args = decodeJson(args, "Invalid JSON arguments")
        if (!object(args)) fail("Arguments must be an object")
        const origin = eventOrigin(snapshotRule, event)
        if (has(tools, name) || origin) projection(name, args, undefined, undefined, origin)
        return { kind: "snapshot", turnId: uint64(id(snapshotRule, "turnId", event)), toolIndex: uint64(id(snapshotRule, "toolIndex", event)), callId, name, arguments: args, ready: true,
          ...(origin ? { origin } : {}) }
      }
      if (matching(resultRule, event)) {
        const callId = id(resultRule, "callId", event), echoed = id(resultRule, "toolCallId", event)
        if (typeof callId !== "string" || !callId || callId !== echoed) fail("Unmatched result identity")
        const selectors = obj(resultRule.content).selectors
        if (!Array.isArray(selectors)) fail("Invalid result content selectors")
        let content: unknown
        for (const raw of selectors) {
          const s = obj(raw)
          if (!s.group) { const value = getAt(event, path(s.path)); if (typeof value === "string") { content = value; break } }
          else {
            const group = path(s.group), star = group.indexOf("*")
            const values = getAt(event, group.slice(0, star))
            if (!Array.isArray(values)) continue
            const when = obj(s.when_group)
            const item = values.find(v => getAt(v, path(when.path)) === when.equals && typeof getAt(v, path(s.path)) === "string")
            if (item !== undefined) { content = getAt(item, path(s.path)); break }
          }
        }
        const turnId = getAt(event, ["data", "turn_id"])
        const normalized = unwrapResult(content, envelopes)
        const origin = eventOrigin(resultRule, event)
        return { kind: "result", callId, ...(turnId === undefined ? {} : { turnId: uint64(turnId) }),
          ...(origin ? { origin } : {}),
          result: { ...withImage(imageRule ? getAt(event, path(imageRule.content_path)) : undefined, normalized),
            ...(origin ? { rawContent: content as string } : {}) } }
      }
      return null
    },
  }
}
const sameNative = (a: NativeCommand, b: NativeCommand) => a.conversationId === b.conversationId && a.terminalId === b.terminalId
/** Pure lifecycle reducer, compared with the Lean interpreter in differential tests. */
export function stepLifecycle(row: LifecycleRow, event: LifecycleEvent): LifecycleRow {
  if (row.phase === "completed") return row
  if (event.kind === "output") return row
  const finish = (r: LifecycleRow): LifecycleRow => r.kind === "terminal_command" && r.native?.conversationId === r.conversationId
    && r.delivered.some(n => sameNative(n, r.native!)) ? { ...r, phase: "completed" } : r
  if (event.kind === "delivered") return finish({ ...row, delivered: [event.native, ...row.delivered] })
  if (event.conversationId !== row.conversationId || event.turnId !== row.turnId || event.callId !== row.callId) return row
  if (event.kind === "snapshot") return event.ready && event.valid ? { ...row, phase: "running" } : row
  if (event.kind === "creation_failed") return { ...row, phase: "completed" }
  return row.kind === "ordinary" ? { ...row, phase: "completed" } : finish({ ...row, native: event.native })
}
