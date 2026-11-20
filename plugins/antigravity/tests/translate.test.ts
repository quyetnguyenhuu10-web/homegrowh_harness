import test from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath, pathToFileURL } from "node:url"

const generated = fileURLToPath(new URL("../dist/index.js", import.meta.url))
const { createResponseTranslator, toAntigravityRequest } =
  await import(pathToFileURL(generated).href)

const target = { projectId: "sample-project", model: "antigravity/gemini-3.1-pro",
  sessionId: "conversation-42" }

test("one model ID routes each reasoning effort to 9Router tiered upstream IDs", () => {
  const input = { input: [{ role: "user", content: "Hello" }] }
  for (const [model, upstream] of [
    ["gemini-4-carbon", "gemini-4-carbon-high"],
    ["gemini-4-argon", "gemini-4-argon-high"],
    ["gemini-3.8-flash", "gemini-3.8-flash-high"],
    ["gemini-3.7-flash", "gemini-3.7-flash-tiered"],
    ["gemini-3.6-flash", "gemini-3.6-flash-tiered"],
    ["gemini-3.1-pro", "gemini-pro-agent"],
    ["claude-sonnet-5-5", "claude-sonnet-5-5-high"],
    ["claude-opus-5-5", "claude-opus-5-5-high"],
  ]) {
    const wire = toAntigravityRequest({ ...input, reasoning: { effort: "high" } }, {
      ...target, model: "antigravity/" + model
    })
    assert.equal(wire.model, upstream, model)
    assert.deepEqual(wire.request.generationConfig.thinkingConfig, {
      thinkingLevel: "high", includeThoughts: true
    }, model)
  }
  const medium = toAntigravityRequest({ ...input, reasoning: { effort: "medium" } }, {
    ...target, model: "antigravity/gemini-4-carbon"
  })
  assert.equal(medium.model, "gemini-4-carbon-medium")
  assert.equal(medium.request.generationConfig.thinkingConfig.thinkingLevel, "medium")
  const low = toAntigravityRequest({ ...input, reasoning: { effort: "low" } }, {
    ...target, model: "antigravity/gemini-3.7-flash"
  })
  assert.equal(low.model, "gemini-3.7-flash-tiered")
  assert.equal(low.request.generationConfig.thinkingConfig.thinkingLevel, "low")
  assert.throws(() => toAntigravityRequest({ ...input, reasoning: { effort: "medium" } }, target),
    (cause: unknown) => (cause as { type: string }).type === "validation_error",
    "Gemini 3.1 Pro must not synthesize a medium tier")
  assert.throws(() => toAntigravityRequest({ ...input, reasoning: { effort: "high" } }, {
    ...target, model: "antigravity/claude-sonnet-4-6"
  }), (cause: unknown) => (cause as { type: string }).type === "validation_error",
    "Models without published tiers must not pretend to accept effort overrides")
})

test("9Router executor generates a random project ID when Code Assist has no project", () => {
  const emptyProject = { ...target, projectId: null }
  const input = { input: [{ role: "user", content: "Hello" }] }
  const first = toAntigravityRequest(input, emptyProject)
  const second = toAntigravityRequest(input, emptyProject)
  assert.match(first.project, /^(useful|bright|swift|calm|bold)-(fuze|wave|spark|flow|core)-[0-9a-f]{5}$/)
  assert.notEqual(first.project, second.project)
  assert.equal(toAntigravityRequest(input, target).project, "sample-project")
})

test("Antigravity translates Responses text, images and tools with stable identity", () => {
  const body = {
    model: target.model, instructions: "Follow these instructions",
    input: [{ role: "user", content: [
      { type: "input_text", text: "Describe this image" },
      { type: "input_image", image_url: "data:image/png;base64,YWJj" },
    ] }],
    tools: [{ type: "function", name: "read-file", description: "Read one file",
      parameters: { type: "object", additionalProperties: false,
        properties: { path: { type: "string" } }, required: ["path"] } }],
  }
  const left = toAntigravityRequest(body, target)
  const right = toAntigravityRequest(body, target)
  assert.equal(left.project, "sample-project")
  assert.equal(left.model, "gemini-pro-agent")
  assert.ok(left.requestId.startsWith("agent/"))
  assert.equal(left.request.sessionId, right.request.sessionId)
  assert.equal(left.requestType, undefined)
  assert.equal(left.request.contents[0].role, "user")
  assert.equal(left.request.contents[0].parts[1].inlineData.data, "YWJj")
  assert.equal(left.request.systemInstruction.parts[0].text, body.instructions)
  assert.equal(left.request.tools[0].functionDeclarations[0].name, "read-file")
  assert.equal(left.request.tools[0].functionDeclarations[0].parameters.additionalProperties, undefined)
})

test("Antigravity strips uniqueItems in the third tool property and nested items", () => {
  const parameters = {
    type: "object", description: "Create a record",
    required: ["name", "value", "missing"],
    properties: {
      name: { type: "string", minLength: 1, maxLength: 40 },
      count: { type: "integer", minimum: 1, maximum: 10 },
      value: {
        type: "array", uniqueItems: true, minItems: 1, maxItems: 20,
        items: { type: "object", additionalProperties: false,
          properties: {
            tags: { type: "array", uniqueItems: true,
              items: { type: "string", format: "uri", errorMessage: "invalid" } },
            count: { type: "integer", exclusiveMinimum: 0, default: 1 },
          },
          required: ["tags"]
        }
      }
    }
  }
  const before = structuredClone(parameters)
  const wire = toAntigravityRequest({
    input: [{ role: "user", content: "Add record" }],
    tools: [{ type: "function", name: "add_record", parameters }]
  }, target)
  const schema = wire.request.tools[0].functionDeclarations[0].parameters
  assert.deepEqual(parameters, before, "Sanitizing outbound schema must not mutate tool registration")
  assert.deepEqual(Object.keys(schema.properties), ["name", "count", "value"])
  assert.equal(schema.properties.value.uniqueItems, undefined)
  assert.equal(schema.properties.value.minItems, undefined)
  assert.equal(schema.properties.value.maxItems, undefined)
  assert.equal(schema.properties.value.items.properties.tags.uniqueItems, undefined)
  assert.equal(schema.properties.value.items.properties.tags.items.format, undefined)
  assert.equal(schema.properties.value.items.properties.tags.items.errorMessage, undefined)
  assert.equal(schema.properties.value.items.properties.count.exclusiveMinimum, undefined)
  assert.equal(schema.properties.value.items.properties.count.default, undefined)
  assert.equal(schema.properties.value.items.properties.count.type, "integer")
  assert.equal(schema.properties.value.items.properties.tags.type, "array")
  assert.deepEqual(schema.required, ["name", "value"])
})

test("Antigravity ports 9Router schema transforms for unions, tuples and type predicates", () => {
  const schema = {
    type: "object",
    properties: {
      enumNumber: { const: 12 },
      tuple: { type: "array", prefixItems: [{ type: "string" }] },
      nested: { allOf: [
        { properties: { first: { type: "string" } }, required: ["first"] },
        { properties: { second: { oneOf: [{ type: "null" }, { type: "integer" }] } } }
      ] },
      mixed: { anyOf: [{ type: "null" }, { type: "string" }] },
      falseItems: { type: "string", items: { type: "string" } },
      falseProperties: { type: "boolean", properties: { ignored: { type: "string" } },
        required: ["ignored"] },
      emptyList: { type: "array", items: {} }
    }
  }
  const wire = toAntigravityRequest({
    input: [{ role: "user", content: "Use tools" }],
    tools: [{ type: "function", name: "complex", parameters: schema }]
  }, target)
  const p = wire.request.tools[0].functionDeclarations[0].parameters.properties
  assert.deepEqual(p.enumNumber.enum, ["12"])
  assert.equal(p.enumNumber.type, "string")
  assert.equal(p.tuple.items.type, "string")
  assert.equal(p.tuple.prefixItems, undefined)
  assert.equal(p.nested.type, "object")
  assert.deepEqual(Object.keys(p.nested.properties), ["first", "second"])
  assert.equal(p.nested.properties.second.type, "integer")
  assert.equal(p.mixed.type, "string")
  assert.equal(p.falseItems.items, undefined)
  assert.equal(p.falseProperties.properties, undefined)
  assert.equal(p.falseProperties.required, undefined)
  assert.equal(p.emptyList.items.type, "string")
})

test("Antigravity tool call and tool result maintain call ID and name", () => {
  const wire = toAntigravityRequest({ input: [
    { type: "function_call", call_id: "call_44", name: "read_file", arguments: '{"path":"a.txt"}' },
    { type: "function_call_output", call_id: "call_44", output: '{"data":"hello"}' },
    { role: "user", content: [{ type: "input_text", text: "Continue" }] },
  ] }, target)
  assert.deepEqual(wire.request.contents[0].parts[0].functionCall, {
    id: "call_44", name: "read_file", args: { path: "a.txt" },
  })
  assert.equal(wire.request.contents[1].parts[0].functionResponse.id, "call_44")
  assert.equal(wire.request.contents[1].parts[0].functionResponse.name, "read_file")
  assert.deepEqual(wire.request.contents[1].parts[0].functionResponse.response,
    { output_location: "following_text_part" })
  assert.deepEqual(wire.request.contents[1].parts[1], { text: '{"data":"hello"}' })
})

test("Consecutive assistant calls and parallel tool results become valid Gemini turns", () => {
  const wire = toAntigravityRequest({ input: [
    { role: "assistant", content: [{ type: "output_text", text: "Reading files" }] },
    { type: "function_call", call_id: "call_a", name: "read_file",
      arguments: '{"path":"a.txt"}', thought_signature: "signed-call" },
    { type: "function_call", call_id: "call_b", name: "read_file",
      arguments: '{"path":"b.txt"}' },
    { type: "function_call_output", call_id: "call_a", output: "alpha" },
    { type: "function_call_output", call_id: "call_b", output: "beta" },
  ] }, target)
  assert.deepEqual(wire.request.contents.map((item: { role: string }) => item.role),
    ["model", "user"])
  assert.equal(wire.request.contents[0].parts.length, 3)
  assert.equal(wire.request.contents[0].parts[1].thoughtSignature, "signed-call")
  assert.equal(wire.request.contents[1].parts.length, 4)
  assert.equal(wire.request.contents[1].parts[0].functionResponse.id, "call_a")
  assert.deepEqual(wire.request.contents[1].parts[1], { text: "alpha" })
  assert.equal(wire.request.contents[1].parts[2].functionResponse.id, "call_b")
  assert.deepEqual(wire.request.contents[1].parts[3], { text: "beta" })
})

test("Gemini chunks become canonical Responses SSE events, preserving function call and usage", () => {
  const translator = createResponseTranslator()
  const first = translator.onChunk({ response: { candidates: [{ content: {
    role: "model", parts: [{ text: "Hello " }] } }] } })
  assert.equal(first[0].type, "response.created")
  assert.equal(first[1].type, "response.output_text.delta")
  assert.equal(first[1].delta, "Hello ")
  const second = translator.onChunk({ response: { candidates: [{ content: {
    role: "model", parts: [
      { text: "world" },
      { functionCall: { id: "call_8", name: "read_file", args: { path: "a" } },
        thoughtSignature: "signature-test" },
    ] } }], usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 4,
      totalTokenCount: 13 } } })
  assert.equal(second[0].delta, "world")
  const tail = translator.finish()
  assert.equal(tail[0].type, "response.output_item.done")
  assert.equal(tail[0].item.content[0].text, "Hello world")
  assert.equal(tail[1].item.type, "function_call")
  assert.equal(tail[1].item.call_id, "call_8")
  assert.equal(tail[1].item.arguments, '{"path":"a"}')
  assert.equal(tail[1].item.thought_signature, "signature-test")
  assert.equal(tail[2].type, "response.completed")
  assert.equal(tail[2].response.usage.total_tokens, 13)
  assert.deepEqual(translator.finish(), [])
})

test("Gemini cache hit, reasoning and all raw usage metadata survive Responses conversion", () => {
  const translator = createResponseTranslator()
  const upstreamUsage = {
    promptTokenCount: 400, candidatesTokenCount: 35, thoughtsTokenCount: 15,
    cachedContentTokenCount: 250, totalTokenCount: 450,
    promptTokensDetails: [{ modality: "TEXT", tokenCount: 400 }],
    cacheTokensDetails: [{ modality: "TEXT", tokenCount: 250 }],
    toolUsePromptTokenCount: 8
  }
  translator.onChunk({ response: { candidates: [{ content: {
    parts: [{ text: "Done" }] } }], usageMetadata: upstreamUsage } })
  const terminal = translator.finish().at(-1)
  assert.equal(terminal?.type, "response.completed")
  assert.deepEqual(terminal?.response.usage, {
    input_tokens: 400, output_tokens: 50, total_tokens: 450,
    input_tokens_details: { cached_tokens: 250 },
    output_tokens_details: { reasoning_tokens: 15 },
  })
  assert.deepEqual(terminal?.response.usage_metadata, upstreamUsage,
    "Google's extra usage fields must remain available, not be silently dropped")
  assert.equal(upstreamUsage.cachedContentTokenCount, 250)
})

test("Gemini keeps explicitly reported zero cache hits distinct from missing cache data", () => {
  const miss = createResponseTranslator()
  miss.onChunk({ response: { candidates: [{ content: { parts: [{ text: "ok" }] } }],
    usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2,
      cachedContentTokenCount: 0, thoughtsTokenCount: 0, totalTokenCount: 6 } } })
  const missing = createResponseTranslator()
  missing.onChunk({ response: { candidates: [{ content: { parts: [{ text: "ok" }] } }],
    usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 6 } } })
  assert.deepEqual(miss.finish().at(-1)?.response.usage.input_tokens_details, { cached_tokens: 0 })
  assert.deepEqual(miss.finish().at(-1), undefined, "finish should be idempotent")
  assert.equal(missing.finish().at(-1)?.response.usage.input_tokens_details, undefined)
})

test("Unsupported input is rejected instead of silently discarded", () => {
  assert.throws(() => toAntigravityRequest({ input: [{
    role: "user", content: [{ type: "input_image", image_url: "https://example.com/a.png" }],
  }] }, target), (cause: unknown) => (cause as { type: string }).type === "validation_error")
  assert.throws(() => toAntigravityRequest({ input: [{
    type: "function_call_output", call_id: "missing", output: "{}",
  }] }, target), (cause: unknown) => (cause as { type: string }).type === "validation_error")
  assert.throws(() => toAntigravityRequest({ input: [{
    role: "user", content: [{ type: "input_text", text: "test" }],
  }], tools: [{ type: "web_search" }] }, target),
  (cause: unknown) => (cause as { type: string }).type === "validation_error")
})

test("Gemini MAX_TOKENS is incomplete, never an invented successful completion", () => {
  const translator = createResponseTranslator()
  translator.onChunk({ candidates: [{
    content: { parts: [{ text: "truncated" }] }, finishReason: "MAX_TOKENS",
  }] })
  const tail = translator.finish()
  const terminal = tail.at(-1)
  assert.equal(terminal?.type, "response.incomplete")
  assert.equal(terminal?.response.status, "incomplete")
  assert.equal(terminal?.response.incomplete_details.reason, "max_output_tokens")
})
