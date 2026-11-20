import assert from "node:assert/strict"
import { test } from "node:test"
import { isRequest, isTextAppearance } from "../dist/protocol.public.js"

const appearance = () => Object.fromEntries(["ai", "user", "tool", "repository", "conversation"]
  .map(key => [key, { fontFamily: "", color: "" }]))
const request = textAppearance => ({ method: "set_ui_preferences", preferences: {
  locale: "en", showTodoList: true, userBubbleColor: "#212225", textAppearance,
} })

test("text appearance is additive and accepts complete font stacks and hex colors", () => {
  assert.equal(isRequest(request(undefined)), true)
  const value = appearance()
  value.ai = { fontFamily: ' "Segoe UI", sans-serif ', color: "#aBc123" }
  assert.equal(isTextAppearance(value), true)
  assert.equal(isRequest(request(value)), true)
  value.ai.fontFamily = "x".repeat(160)
  assert.equal(isRequest(request(value)), true)
})

test("Web search keyword color accepts optional or empty/default values and rejects invalid inputs", () => {
  const base = request(undefined)
  assert.equal(isRequest(base), true)
  for (const color of ["", "#ABCDEF", "#a1b2c3"]) {
    assert.equal(isRequest({ ...base, preferences: { ...base.preferences, webKeywordColor: color } }), true)
  }
  for (const color of [null, 12, {}, "#123", "red", "#12345678", "var(--injected)"]) {
    assert.equal(isRequest({ ...base, preferences: { ...base.preferences, webKeywordColor: color } }), false)
  }
})

test("text appearance rejects partial records, invalid colors and CSS injection", () => {
  for (const invalid of [null, [], false, "", {}, { ai: { fontFamily: "", color: "" } }]) {
    assert.equal(isTextAppearance(invalid), false)
    assert.equal(isRequest(request(invalid)), false)
  }
  for (const invalid of [null, 1, "red", "#fff", "#12345678", " #123456", "#GG0000"]) {
    const value = appearance(); value.tool.color = invalid
    assert.equal(isRequest(request(value)), false)
  }
  for (const invalid of [null, 1, "x".repeat(161), ...";{}<>\\()", "x\n", "x\t", "x\0", "x\u007f", "x\u0085"]) {
    const value = appearance(); value.repository.fontFamily = invalid
    assert.equal(isRequest(request(value)), false, JSON.stringify(invalid))
  }
  for (const key of Object.keys(appearance())) {
    const partial = appearance(); delete partial[key]
    assert.equal(isRequest(request(partial)), false)
    for (const field of ["fontFamily", "color"]) {
      const value = appearance(); delete value[key][field]
      assert.equal(isRequest(request(value)), false)
    }
  }
})
