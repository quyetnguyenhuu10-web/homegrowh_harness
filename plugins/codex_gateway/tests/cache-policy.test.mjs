import test from "node:test";
import assert from "node:assert/strict";
import {
  applyPromptCacheTtl, cachePrefixFingerprint, identifyLitePrefix,
  serializeCodexWire, toCodexRequest,
} from "../dist/backend/websocket.mjs";
import { createGateway } from "../dist/backend/plugin.public.mjs";

const conversation = "conversation-restored-after-desktop-restart";
const tool = { type: "function", name: "Execute", description: "Dispatch tools",
  parameters: { type: "object", properties: {
    calls: { type: "array", items: { type: "object",
      properties: { tool: { type: "string" }, data: { type: "object" } } } },
  } } };
const restoredTool = { name: "Execute", parameters: {
  properties: { calls: { items: { properties: {
    data: { type: "object" }, tool: { type: "string" },
  }, type: "object" }, type: "array" } }, type: "object",
}, description: "Dispatch tools", type: "function" };

function wire(model, selectedTool, input) {
  return identifyLitePrefix(toCodexRequest({
    model, instructions: "Unchanged developer rules",
    tools: [selectedTool], reasoning: { effort: "high" }, input,
  }), conversation);
}

test("cold restart keeps the exact static cache prefix for Lite and Full Responses", () => {
  const oldUser = { role: "user", content: "Inspect project" };
  const output = { type: "reasoning", id: "rs_kept",
    encrypted_content: "opaque-encrypted-content", summary: [] };
  const newUser = { role: "user", content: "Continue after reopening" };
  for (const model of ["codex/gpt-6.1-sol", "codex/gpt-5.6-sol"]) {
    const initial = wire(model, tool, [oldUser]);
    // JSON restore changes object key insertion order but not the canonical data.
    const resumed = wire(model, structuredClone(restoredTool),
      JSON.parse(JSON.stringify([oldUser, output, newUser])));
    const prefixLength = model.includes("6.1") ? 2 : 1;
    assert.equal(serializeCodexWire(initial.input.slice(0, prefixLength)),
      serializeCodexWire(resumed.input.slice(0, prefixLength)));
    assert.equal(cachePrefixFingerprint(initial), cachePrefixFingerprint(resumed));
    assert.ok(resumed.input.some(item => item.type === "reasoning"
      && item.encrypted_content === output.encrypted_content),
    "restored history must still be included; a cache fingerprint cannot replace it");
  }
});

test("cache trace fingerprint changes on real changes but not on newly appended history", () => {
  const original = wire("codex/gpt-6.1-sol", tool, [{ role: "user", content: "A" }]);
  const longer = wire("codex/gpt-6.1-sol", tool,
    [{ role: "user", content: "A" }, { role: "user", content: "B" }]);
  assert.equal(cachePrefixFingerprint(original), cachePrefixFingerprint(longer));
  assert.notEqual(cachePrefixFingerprint(original),
    cachePrefixFingerprint(wire("codex/gpt-6.1-sol", { ...tool, description: "Changed" },
      [{ role: "user", content: "A" }])));
  assert.notEqual(cachePrefixFingerprint(original),
    cachePrefixFingerprint(wire("codex/gpt-5.6-sol", tool,
      [{ role: "user", content: "A" }])));
  assert.notEqual(cachePrefixFingerprint(original),
    cachePrefixFingerprint({ ...original, prompt_cache_key: "different-conversation" }));
});

test("TTL is opt-in, model-gated and never overrides explicit caller options", () => {
  const fixture = model => wire(model, tool, [{ role: "user", content: "Hello" }]);
  const unset = fixture("codex/gpt-6.1-sol");
  const baseline = cachePrefixFingerprint(unset);
  assert.equal(applyPromptCacheTtl(unset, undefined), unset);
  assert.equal(unset.prompt_cache_options, undefined);
  for (const model of ["codex/gpt-6.1-sol", "codex/gpt-5.6-sol"]) {
    const request = fixture(model);
    applyPromptCacheTtl(request, "12h");
    assert.deepEqual(request.prompt_cache_options, { ttl: "12h" });
  }
  assert.notEqual(baseline, cachePrefixFingerprint(
    applyPromptCacheTtl(fixture("codex/gpt-6.1-sol"), "12h")));
  const old = fixture("codex/gpt-5.5-sol");
  applyPromptCacheTtl(old, "12h");
  assert.equal(old.prompt_cache_options, undefined);
  const explicit = toCodexRequest({ model: "codex/gpt-5.6-sol",
    input: "Hello", prompt_cache_options: { ttl: "30m", mode: "implicit" } });
  applyPromptCacheTtl(explicit, "12h");
  assert.deepEqual(explicit.prompt_cache_options, { ttl: "30m", mode: "implicit" });
  assert.throws(() => applyPromptCacheTtl(unset, "24h"), /must be 30m or 12h/);
  assert.throws(() => createGateway({ apiKey: "0123456789abcdef0123456789abcdef",
    websocketMode: "off", promptCacheTtl: "24h" }), /must be 30m or 12h/);
});
