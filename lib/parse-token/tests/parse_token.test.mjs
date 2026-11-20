import { test } from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { createTokenDeltaParser } from "../dist/parse_token.public.js"

const document = JSON.parse(await readFile(new URL("../dist/token.json", import.meta.url), "utf8"))
const parser = createTokenDeltaParser(document)

const chat = { choices: [{ index: 0, delta: {
  content: "Xin chào", reasoning_content: "Suy nghĩ", reasoning: "not double counted",
} }, { index: 1, delta: { content: "Hello" } }] }
const responses = [
  { type: "response.output_text.delta", output_index: 2, delta: "Đáp án" },
  { type: "response.reasoning_summary_text.delta", output_index: 2, delta: "Phân tích" },
]

test("all three production model_protocol vendors support both endpoint DSLs", () => {
  for (const vendor of ["openai", "deepseek", "nanoGPT"]) {
    assert.deepEqual(parser.parse(vendor, "chat_completions", chat), [
      { channel: "content", text: "Xin chào", scope: "0" },
      { channel: "content", text: "Hello", scope: "1" },
      { channel: "reasoning", text: "Suy nghĩ", scope: "0" },
    ])
    assert.deepEqual(responses.flatMap(event => parser.parse(vendor, "responses", event)), [
      { channel: "content", text: "Đáp án", scope: "2" },
      { channel: "reasoning", text: "Phân tích", scope: "2" },
    ])
  }
})

test("vendor endpoints previously modeled by Lean use the same engine", () => {
  assert.deepEqual(parser.parse("mistral", "chat_completions", chat), [
    { channel: "content", text: "Xin chào", scope: "0" },
    { channel: "content", text: "Hello", scope: "1" },
    { channel: "reasoning", text: "Suy nghĩ", scope: "0" },
  ])
  assert.deepEqual(parser.parse("cohere", "chat_v2", {
    type: "content-delta", delta: { message: { content: { text: "Cohere" } } },
  }), [{ channel: "content", text: "Cohere", scope: "0" }])
  assert.deepEqual(parser.parse("anthropic", "messages", {
    type: "content_block_delta", index: 7, delta: { type: "text_delta", text: "Anthropic" },
  }), [{ channel: "content", text: "Anthropic", scope: "7" }])
  assert.deepEqual(parser.parse("anthropic", "messages", {
    type: "content_block_delta", index: 7, delta: { type: "thinking_delta", thinking: "Thought" },
  }), [{ channel: "reasoning", text: "Thought", scope: "7" }])
  assert.deepEqual(parser.parse("gemini", "generate_content", { candidates: [
    { content: { parts: [{ text: "thought", thought: true }, { text: "answer" }] } },
    { content: { parts: [{ text: "other answer" }] } },
  ] }), [
    { channel: "content", text: "answer", scope: "0" },
    { channel: "content", text: "other answer", scope: "1" },
    { channel: "reasoning", text: "thought", scope: "0" },
  ])
})

test("non-text events, null deltas and unrelated markers cannot manufacture output", () => {
  for (const vendor of ["openai", "deepseek", "nanoGPT"]) {
    assert.deepEqual(parser.parse(vendor, "chat_completions", {
      choices: [{ delta: { role: "assistant", content: null, tool_calls: [] } }],
    }), [])
    assert.deepEqual(parser.parse(vendor, "responses", {
      type: "response.function_call_arguments.delta", delta: "secret tool arguments",
    }), [])
  }
  assert.deepEqual(parser.parse("anthropic", "messages", {
    type: "content_block_delta", delta: { type: "input_json_delta", partial_json: "tool args" },
  }), [])
  assert.deepEqual(parser.parse("cohere", "chat_v2", { type: "message-end" }), [])
  assert.deepEqual(parser.parse("gemini", "generate_content", { candidates: [] }), [])
})

test("unknown profile, duplicate profile, malformed paths, wrong type all fail closed", () => {
  assert.throws(() => parser.parse("unknown", "chat_completions", chat))
  assert.throws(() => parser.parse("openai", "chat_completions", {
    choices: [{ delta: { content: { text: "not a string" } } }],
  }))
  assert.throws(() => parser.parse("openai", "chat_completions", { choices: {} }))
  assert.throws(() => createTokenDeltaParser({
    ...document, profiles: [...document.profiles, document.profiles[0]],
  }))
  assert.throws(() => createTokenDeltaParser({ version: 1, profiles: [{
    vendor: "x", endpoint: "y", selectors: [{
      channel: "content", group: ["*"], value: [],
    }],
  }] }))
})

test("fragment boundaries do not change text and streams remain scoped", () => {
  const fragments = ["ắ", "🙂", "b", "c"]
  const separately = fragments.flatMap(text => parser.parse("deepseek", "chat_completions", {
    choices: [{ index: 0, delta: { content: text } }],
  }))
  const joined = parser.parse("deepseek", "chat_completions", {
    choices: [{ index: 0, delta: { content: fragments.join("") } }],
  })
  assert.equal(separately.map(part => part.text).join(""), joined[0]?.text)
  assert.ok(separately.every(part => part.scope === "0" && part.channel === "content"))
})

test("errors preserve the six-field envelope, operation, classification and original context", () => {
  const check = (operation, type, data) => error => {
    assert.deepEqual(Object.keys(error).sort(), ["causes", "data", "message", "operation", "source", "type"])
    assert.equal(error.source, "parse_token")
    assert.equal(error.operation, operation)
    assert.equal(error.type, type)
    assert.ok(typeof error.message === "string" && error.message.length > 0)
    assert.deepEqual(error.data, [data])
    assert.deepEqual(error.causes, [])
    return true
  }
  assert.throws(() => createTokenDeltaParser({ version: 2 }), check("compile_rules", "validation_error", {}))
  assert.throws(() => createTokenDeltaParser({ ...document, profiles: [...document.profiles, document.profiles[0]] }),
    check("compile_rules", "validation_error", { vendor: "openai", endpoint: "chat_completions" }))
  assert.throws(() => parser.parse("OpenAI", "responses", {}),
    check("parse_delta", "validation_error", { vendor: "OpenAI", endpoint: "responses" }))
  assert.throws(() => parser.parse("openai", "responses", "data: [DONE]"),
    check("parse_delta", "protocol_error", { vendor: "openai", endpoint: "responses" }))
  assert.throws(() => parser.parse("openai", "chat_completions", { choices: {} }),
    check("parse_delta", "protocol_error", { step: "*" }))
  assert.throws(() => parser.parse("openai", "responses", { type: "response.output_text.delta", delta: 1 }),
    check("parse_delta", "protocol_error", { vendor: "openai", endpoint: "responses", channel: "content" }))
  assert.throws(() => parser.parse("openai", "responses", { type: "response.output_text.delta", delta: "text", output_index: {} }),
    check("parse_delta", "protocol_error", { vendor: "openai", endpoint: "responses" }))
})

test("whitespace, Unicode, scope and channel survive interleaving without hidden accumulation", () => {
  const fixtures = [
    { type: "response.output_text.delta", output_index: 7, delta: "  chào 🙂\n" },
    { type: "response.reasoning_summary_text.delta", output_index: 7, delta: " nghĩ " },
    { type: "response.output_text.delta", output_index: 8, delta: "other" },
    { type: "response.output_text.delta", output_index: 7, delta: "next" },
  ]
  assert.deepEqual(fixtures.flatMap(payload => parser.parse("openai", "responses", payload)), [
    { channel: "content", scope: "7", text: "  chào 🙂\n" },
    { channel: "reasoning", scope: "7", text: " nghĩ " },
    { channel: "content", scope: "8", text: "other" },
    { channel: "content", scope: "7", text: "next" },
  ])
  assert.deepEqual(parser.parse("openai", "responses", fixtures[0]), [
    { channel: "content", scope: "7", text: "  chào 🙂\n" },
  ])
})
