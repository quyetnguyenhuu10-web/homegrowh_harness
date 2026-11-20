import test from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath, pathToFileURL } from "node:url"

const generated = fileURLToPath(new URL("../dist/index.js", import.meta.url))
const { toAntigravityRequest } = await import(pathToFileURL(generated).href)
const target = { projectId: "sample-project", model: "antigravity/gemini-3.1-pro",
  sessionId: "tool-text-check" }

for (const [label, output] of [
  ["web multiline", "[web-test] web\nSearch: kiểm tra\nResults: 2\n\n1. Tiêu đề"],
  ["CRLF and literal escapes", "first\r\nsecond\nLiteral: \\n \\r \\t C:\\new\\test"],
  ["JSON-looking string", '{"data":"hello","count":2}'],
  ["JSON scalar", "false"],
  ["empty output", ""],
  ["failed tool", "Error: permission denied\nOriginal cause: access denied"],
]) {
  test(`tool text preserves ${label} through the vendor JSON wire`, () => {
    const input = [
      { type: "function_call", call_id: "call_text", name: "Execute", arguments: "{}" },
      { type: "function_call_output", call_id: "call_text", output },
    ]
    const original = structuredClone(input)
    const wire = JSON.parse(JSON.stringify(toAntigravityRequest({ input }, target)))
    const parts = wire.request.contents[1].parts
    assert.deepEqual(parts, [
      { functionResponse: { id: "call_text", name: "Execute",
        response: { output_location: "following_text_part" } } },
      { text: output },
    ])
    assert.equal(parts[1].text, output)
    assert.deepEqual(input, original, "projection must not mutate stored history")
  })
}

test("parallel tool outputs remain paired before a user follow-up", () => {
  const wire = toAntigravityRequest({ input: [
    { type: "function_call", call_id: "a", name: "read", arguments: "{}" },
    { type: "function_call", call_id: "b", name: "web", arguments: "{}" },
    { type: "function_call_output", call_id: "a", output: "A\nsecond line" },
    { type: "function_call_output", call_id: "b", output: "B\nsecond line" },
    { role: "user", content: "Continue" },
  ] }, target)
  assert.deepEqual(wire.request.contents.map((item: { role: string }) => item.role),
    ["model", "user"])
  const parts = wire.request.contents[1].parts
  assert.equal(parts.length, 5)
  assert.equal(parts[0].functionResponse.id, "a")
  assert.deepEqual(parts[1], { text: "A\nsecond line" })
  assert.equal(parts[2].functionResponse.id, "b")
  assert.deepEqual(parts[3], { text: "B\nsecond line" })
  assert.deepEqual(parts[4], { text: "Continue" })
})

test("non-string structured output keeps its existing response envelope", () => {
  const output = { error: { message: "denied", causes: [] } }
  const wire = toAntigravityRequest({ input: [
    { type: "function_call", call_id: "structured", name: "read", arguments: "{}" },
    { type: "function_call_output", call_id: "structured", output },
  ] }, target)
  assert.deepEqual(wire.request.contents[1].parts, [
    { functionResponse: { id: "structured", name: "read", response: { result: output } } },
  ])
})
