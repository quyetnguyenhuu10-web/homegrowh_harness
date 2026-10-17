import { test } from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { createTokenDeltaParser } from "../dist/parse_token.public.js"

const document = JSON.parse(await readFile(new URL("../src/token.json", import.meta.url), "utf8"))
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
