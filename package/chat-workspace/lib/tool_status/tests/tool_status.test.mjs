import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { createToolStatusParser } from "../dist/tool_status.public.js"

const rules = JSON.parse(readFileSync(new URL("../tool_status.json", import.meta.url), "utf8"))
const uiContract = readFileSync(new URL("../../../src/presentation/tool_renderer.types.ts", import.meta.url), "utf8")

const types = new Set(["uint64", "nonempty_string", "string", "boolean", "positive_integer",
  "nonnegative_integer", "integer", "enum", "object", "array", "string_or_string_array",
  "string_or_integer", "base64"])
const sources = new Set(["arguments", "value", "result", "tool_name", "item", "terminal_history", "origin"])
const transforms = new Set(["to_string", "ensure_string_array", "computer_target_label",
  "computer_action_label"])
const decoders = new Set(["json_if_string"])
const has = (object, name) => Object.prototype.hasOwnProperty.call(object, name)
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value)

function selector(field, name) {
  assert.ok(isObject(field), `${name}: selector must be an object`)
  assert.ok(sources.has(field.from), `${name}: unknown source`)
  assert.ok(types.has(field.type), `${name}: unknown type`)
  assert.equal(has(field, "path") === has(field, "paths"), false, `${name}: exactly one path or paths`)
  const paths = has(field, "path") ? [field.path] : field.paths
  assert.ok(Array.isArray(paths) && paths.length > 0, `${name}: nonempty paths`)
  for (const path of paths) {
    assert.ok(Array.isArray(path) && path.every(step =>
      typeof step === "string" && step.length > 0 || Number.isSafeInteger(step) && step >= 0),
    `${name}: path must be a static JSON selector`)
  }
  if (has(field, "transform")) assert.ok(transforms.has(field.transform), `${name}: transform unsupported`)
  if (has(field, "decode")) assert.ok(decoders.has(field.decode), `${name}: decoder unsupported`)
  if (has(field, "values")) {
    assert.equal(field.type, "enum")
    assert.ok(Array.isArray(field.values) && field.values.length > 0)
  }
  for (const flag of ["optional", "required", "nullable", "deferred"]) {
    if (has(field, flag)) assert.equal(typeof field[flag], "boolean", `${name}: invalid ${flag}`)
  }
  assert.ok(!(field.required && field.optional), `${name}: contradictory selectors`)
  if (field.from === "terminal_history") assert.equal(field.deferred, true)
}

function predicate(value, name) {
  assert.ok(isObject(value) && sources.has(value.from), `${name}: predicate source`)
  assert.ok(Array.isArray(value.path), `${name}: predicate path`)
  assert.equal(has(value, "equals") === has(value, "exists"), false,
    `${name}: predicate requires equals XOR exists`)
  if (has(value, "exists")) assert.equal(value.exists, true)
}

function expression(value, name) {
  assert.ok(isObject(value), `${name}: expression must be an object`)
  const forms = ["literal", "object", "array", "choose", "from"].filter(key => has(value, key))
  assert.equal(forms.length, 1, `${name}: exactly one expression form`)
  if (has(value, "object")) {
    assert.ok(isObject(value.object))
    for (const [key, child] of Object.entries(value.object)) expression(child, `${name}.${key}`)
  } else if (has(value, "array")) {
    selector(value.array, `${name}.array`)
    expression(value.item, `${name}.item`)
  } else if (has(value, "choose")) {
    predicate(value.choose.when, `${name}.choose.when`)
    expression(value.choose.then, `${name}.choose.then`)
    expression(value.choose.else, `${name}.choose.else`)
  } else if (has(value, "from")) selector(value, name)
  if (has(value, "when")) {
    predicate(value.when, `${name}.when`)
    assert.ok(has(value, "otherwise"), `${name}: condition requires an else value`)
  }
}

function pathOf(value, path) {
  let current = value
  for (const part of path) {
    if (current === null || current === undefined || !has(Object(current), part)) return undefined
    current = current[part]
  }
  return current
}

function valid(value, type) {
  if (value === undefined || value === null) return false
  switch (type) {
    case "nonempty_string": return typeof value === "string" && value.length > 0
    case "string": case "base64": return typeof value === "string"
    case "boolean": return typeof value === "boolean"
    case "uint64": case "nonnegative_integer": return Number.isSafeInteger(value) && value >= 0
    case "positive_integer": return Number.isSafeInteger(value) && value > 0
    case "integer": return Number.isSafeInteger(value)
    case "enum": return typeof value === "string"
    case "object": return isObject(value)
    case "array": return Array.isArray(value)
    case "string_or_string_array":
      return typeof value === "string" || Array.isArray(value) && value.every(x => typeof x === "string")
    case "string_or_integer": return typeof value === "string" || Number.isSafeInteger(value)
    default: throw new Error("Unsupported reference type: " + type)
  }
}

function readSelector(inputs, field) {
  const root = inputs[field.from]
  const paths = has(field, "path") ? [field.path] : field.paths
  let result = paths.map(path => pathOf(root, path)).find(x => valid(x, field.type))
  if (result === undefined && has(field, "default")) result = field.default
  if (result === undefined) {
    if (field.required) throw new Error("Required field was missing or invalid")
    return undefined
  }
  if (field.type === "enum") assert.ok(field.values.includes(result))
  if (field.transform === "ensure_string_array")
    result = typeof result === "string" ? result ? [result] : [] : result
  if (field.transform === "to_string") result = String(result)
  return result
}

function readEvent(event, schema) {
  if (event.source !== schema.match.source || event.type !== schema.match.type) return null
  const identity = Object.fromEntries(Object.entries(schema.identity)
    .map(([key, field]) => [key, readSelector({ event }, { ...field, from: "event" })]))
  return identity
}

function contentFrom(event, schema) {
  for (const entry of schema.content.selectors) {
    if (entry.path && !entry.group) {
      const value = pathOf(event, entry.path)
      if (typeof value === entry.type) return value
      continue
    }
    const wildcardIndex = entry.group?.indexOf("*")
    if (wildcardIndex === undefined || wildcardIndex < 0) continue
    const collection = pathOf(event, entry.group.slice(0, wildcardIndex))
    if (!Array.isArray(collection)) continue
    for (const item of collection) {
      if (pathOf(item, entry.when_group.path) !== entry.when_group.equals) continue
      const value = pathOf(item, entry.path)
      if (typeof value === entry.type) return value
    }
  }
  throw new Error("Native tool result has no usable text content")
}

function normalizeResult(event) {
  const schema = rules.events.result
  if (event.source !== schema.match.source || event.type !== schema.match.type) return null
  const callId = pathOf(event, schema.identity.callId.path)
  const toolCallId = pathOf(event, schema.identity.toolCallId.path)
  if (!callId || callId !== toolCallId) throw new Error("Unmatched tool result identity")
  const content = contentFrom(event, schema)
  let body
  try { body = JSON.parse(content) }
  catch { return { callId, success: true, value: { output: content }, error: null } }
  const envelope = schema.content && schema.envelopes[0]
  assert.equal(envelope.policy, "any_failure_else_first_nonnull_object_value")
  if (Array.isArray(body.results)) {
    const failed = body.results.find(entry => entry.ok === false)
    if (failed) return { callId, success: false, value: null, error: failed.error }
    const found = body.results.find(entry => isObject(entry.value))
    return { callId, success: true, value: found?.value ?? null, error: null }
  }
  if (isObject(body) && typeof body.ok === "boolean")
    return { callId, success: body.ok, value: body.ok ? body.value : null,
      error: body.ok ? null : body.error }
  if (isObject(body)) return { callId, success: true, value: body, error: null }
  throw new Error("Reference fixture expects the real native results envelope")
}

test("DSL matches native normalized event layout, not raw SSE vendor layouts", () => {
  assert.equal(rules.version, 1)
  assert.equal(rules.input.format, "sessions_v2_eventport")
  assert.equal(rules.input.vendor, "*")
  assert.equal(rules.input.endpoint, "*")
  for (const [name, event] of Object.entries(rules.events)) {
    assert.ok(isObject(event.match), name)
    if (name !== "terminal") {
      assert.equal(event.match.source, "sessions_v2")
      assert.ok(Object.keys(event.identity).length >= 2)
      for (const field of Object.values(event.identity)) assert.equal(field.required, true)
    }
  }
  assert.deepEqual(rules.events.result.identity.toolCallId.path, ["data", "result", "tool_call_id"])
  assert.equal(rules.events.snapshot.start, "ready_and_valid_tool_arguments")
})

test("every declared UI tool has a renderer and validated declarative payload expressions", () => {
  const base = uiContract.match(/type RendererPayloadMap = \{([\s\S]*?)\n\}/)[1]
  const computer = uiContract.match(/export type ComputerActionToolName =([\s\S]*?)\nexport type GlobResult/)[1]
  const extra = uiContract.match(/export type RenderToolPayloadMap =[\s\S]*?& \{([\s\S]*?)\n\}/)[1]
  const names = new Set([
    ...[...base.matchAll(/^  ([A-Za-z][A-Za-z0-9_]*):/gm)].map(match => match[1]),
    ...[...computer.matchAll(/"([A-Za-z][A-Za-z0-9_]*)"/g)].map(match => match[1]),
    ...[...extra.matchAll(/^  ([A-Za-z][A-Za-z0-9_]*):/gm)].map(match => match[1]),
  ])
  assert.equal(names.size, 47, "Unexpected change to the public UI tool contract")
  assert.deepEqual([...rules.uiOwned].sort(), ["cancel", "summary"])
  assert.equal(Object.keys(rules.tools).length, 47)
  for (const name of names) {
    if (rules.uiOwned.includes(name)) {
      assert.equal(rules.tools[name], undefined,
        `UI-owned status ${name} must not fabricate a provider tool call`)
      continue
    }
    assert.ok(Object.values(rules.tools).some(rule => rule.renderer === name)
      || Object.values(rules.dynamicTools).some(rule => rule.renderer === name),
      `No declaration projects to UI renderer ${name}`)
  }
  for (const [name, fields] of Object.entries(rules.templates))
    for (const [field, expressionRule] of Object.entries(fields))
      expression(expressionRule, `template ${name}.${field}`)
  for (const [name, rule] of Object.entries(rules.tools)) {
    assert.ok(names.has(rule.renderer), `${name}: unknown UI renderer`)
    assert.ok(has(rules.lifecycles, rule.lifecycle), `${name}: unknown lifecycle`)
    assert.ok(!rule.extends || has(rules.templates, rule.extends), `${name}: unknown template`)
    if (rule.fields) for (const [field, value] of Object.entries(rule.fields))
      expression(value, `tool ${name}.${field}`)
  }
  for (const [name, rule] of Object.entries(rules.dynamicTools)) {
    assert.ok(names.has(rule.renderer), `dynamic ${name}: unknown UI renderer`)
    assert.ok(has(rules.lifecycles, rule.lifecycle), `dynamic ${name}: unknown lifecycle`)
    for (const [field, value] of Object.entries(rule.fields))
      expression(value, `dynamic ${name}.${field}`)
  }
})

test("read batch fixture projects filePath/offset/limit identically for every provider", () => {
  const parser = createToolStatusParser(rules)
  const snapshot = { source: "sessions_v2", type: "tool_snapshot", data: {
    turn_id: 5, tool_index: 1, ready: true,
    tool_call: { id: "read-1", function: { name: "read",
      arguments: JSON.stringify({ reads: [{ filePath: "src/main.ts", offset: 9, limit: 60 }] }) } },
  } }
  const result = { source: "sessions_v2", type: "tool_result", data: {
    call_id: "read-1", result: { tool_call_id: "read-1",
      content: JSON.stringify({ results: [{ ok: true, value: { output: "hello" }, error: null }] }) },
  } }
  for (const provider of ["openai_chat", "deepseek_responses", "bonsai_chat"]) {
    const event = structuredClone(snapshot)
    event.provider = provider
    assert.equal(pathOf(event, rules.events.snapshot.identity.callId.path), "read-1")
    assert.equal(readEvent(event, rules.events.snapshot).name, "read")
    const normalized = normalizeResult(result)
    const payload = parser.project("read", parser.parse(event).arguments, {
      success: normalized.success, value: normalized.value, error: normalized.error, failureMessage: "",
    }).payload
    assert.deepEqual(payload.reads, [{ filePath: "src/main.ts", offset: 9, limit: 60 }])
    assert.equal(payload.output, "hello")
  }
})

test("a result with mismatched call identity cannot be projected", () => {
  const event = { source: "sessions_v2", type: "tool_result", data: {
    call_id: "a", result: { tool_call_id: "b", content: "{}" },
  } }
  assert.throws(() => normalizeResult(event), /Unmatched tool result identity/)
})

test("result DSL selects later input_text parts and respects failed native records", () => {
  const event = { source: "sessions_v2", type: "tool_result", data: {
    call_id: "tool-a", result: { tool_call_id: "tool-a", content: [
      { type: "input_image", image_url: "data:image/png;base64,opaque" },
      { type: "input_text", text: JSON.stringify({ results: [
        { ok: true, value: { output: "partial" }, error: null },
        { ok: false, value: null, error: { message: "failure" } },
      ] }) },
    ] },
  } }
  assert.deepEqual(normalizeResult(event), {
    callId: "tool-a", success: false, value: null, error: { message: "failure" },
  })
  event.data.result.content = "plain text"
  assert.deepEqual(normalizeResult(event), {
    callId: "tool-a", success: true, value: { output: "plain text" }, error: null,
  })
  event.data.result.content = [{ type: "input_image" }]
  assert.throws(() => normalizeResult(event), /no usable text content/)
})

test("snapshot not ready is not a UI running transition", () => {
  assert.equal(rules.events.snapshot.start, "ready_and_valid_tool_arguments")
  const snapshot = { source: "sessions_v2", type: "tool_snapshot", data: {
    turn_id: 1, tool_index: 0, ready: false,
    tool_call: { id: "a", function: { name: "read", arguments: "{\"filePath\":" } },
  } }
  assert.equal(pathOf(snapshot, rules.events.snapshot.ready.path), false)
  snapshot.data.ready = true
  assert.throws(() => JSON.parse(pathOf(snapshot, rules.events.snapshot.arguments.path)),
    SyntaxError)
})

test("TerminalRun and TerminalWrite never finish from tool_result; completion requires dispatch ACK", () => {
  for (const name of ["TerminalRun", "TerminalWrite"]) {
    const rule = rules.tools[name]
    const lifecycle = rules.lifecycles[rule.lifecycle]
    assert.equal(lifecycle.toolResult, "attach_native_identity_only")
    assert.equal(lifecycle.finish, rules.events.terminal.completion)
    assert.deepEqual(lifecycle.nativeIdentity, ["conversationId", "terminalId", "commandId"])
    assert.equal(rule.extends, "terminal")
  }
  for (const [name, rule] of Object.entries(rules.tools)) {
    if (name !== "TerminalRun" && name !== "TerminalWrite")
      assert.equal(rule.lifecycle, "ordinary", `${name} must not defer completion`)
  }
})
