import test from "node:test"
import assert from "node:assert/strict"
import { bindCodexEndpoint } from "../dist/session.codex_endpoint.js"

test("optional Codex identity belongs to conversation", () => {
  const base = "http://127.0.0.1:20128/v1/responses"
  const a = bindCodexEndpoint(base, "codex/gpt-6.1-sol", "conversation_A")
  assert.equal(a, base + "?hh_conversation_id=conversation_A")
  assert.equal(bindCodexEndpoint(base, "codex/gpt-6.1-sol", "conversation_A"), a)
  assert.notEqual(bindCodexEndpoint(base, "codex/gpt-6.1-sol", "conversation_B"), a)
  assert.equal(bindCodexEndpoint(base, "codex/gpt-6.1-sol"), base)
  assert.equal(bindCodexEndpoint(base, "other/model", "conversation_A"), base)
  assert.equal(bindCodexEndpoint("https://api.openai.com/v1/responses", "codex/gpt-6.1-sol", "conversation_A"), "https://api.openai.com/v1/responses")
})
