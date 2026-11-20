import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "smol-toml";
import { upstreamModelId, isResponsesLiteModel, toCodexRequest } from "../dist/backend/websocket.mjs";
import { extensionModels, CODEX_MODEL_SELECTION,
  CODEX_COMPACTION_TEST_MODEL_ID, CODEX_COMPACTION_TEST_UPSTREAM_MODEL_ID } from "../dist/backend/websocket.mjs";

// Curated user-facing selection, matching the eight models in the Desktop picker.
// This is NOT the authenticated Codex App Server's supported-model guarantee.
const pickerModels = [
  ["gpt-6.1-sol", "GPT-6.1 Sol"],
  ["gpt-6-astra", "GPT-6 Astra"],
  ["gpt-6-sol", "GPT-6 Sol"],
  ["gpt-6-luna", "GPT-6 Luna"],
  ["gpt-5.6-sol", "GPT-5.6 Sol"],
  ["gpt-5.6-terra", "GPT-5.6 Terra"],
  ["gpt-5.6-luna", "GPT-5.6 Luna"],
  ["gpt_test_compaction", "gpt_test_compaction"],
];

test("GPT-6.1 Sol reasoning choices pass the selected localhost protocol", () => {
  const registry = JSON.parse(readFileSync(new URL("../../../configs/model_protocol.json", import.meta.url), "utf8"));
  const model = extensionModels().find(item => item.model_id === "codex/gpt-6.1-sol");
  assert.equal(model.provider_id, "codex-gateway");
  assert.equal(model.transport_id, "http_sse");
  const mapping = registry.protocols[model.protocol_id].reasoning_effort;
  assert.deepEqual(mapping.path, ["reasoning", "effort"]);
  assert.deepEqual(model.reasoning_efforts, ["low", "medium", "high", "xhigh", "max", "ultra"]);
  for (const effort of model.reasoning_efforts) {
    assert.ok(mapping.allowed.includes(effort), `native protocol must admit ${effort}`);
  }
});

test("Codex extension owns seven standard models and one limited compaction test alias", () => {
  const codexModels = extensionModels();
  assert.equal(codexModels.length, pickerModels.length);
  const found = codexModels.map(model => {
    assert.equal(model.active_endpoint, "http://127.0.0.1:20128/v1/responses");
    assert.equal(model.credential_id, "codex-gateway/local");
    assert.equal(model.transcript, false, "Codex compaction must keep native request context");
    const id = model.model_id.slice("codex/".length);
    assert.ok(upstreamModelId(model.model_id));
    const isCompactionTest = model.model_id === CODEX_COMPACTION_TEST_MODEL_ID;
    assert.equal(model.context_limit, isCompactionTest ? 20000 : 872000,
      `${id} must expose its configured context ceiling`);
    assert.equal(model.compact_threshold, isCompactionTest ? 16000 : 697600,
      `${id} must reserve 20% before compaction`);
    const name = model.name;
    assert.ok(name, "Model display name must be present");
    assert.ok(!id.includes("[1m]") && !id.includes("-review"), "No synthetic gateway aliases in the picker");
    return [id, name];
  });
  assert.deepEqual(found, pickerModels);
  assert.deepEqual(CODEX_MODEL_SELECTION.map(model => [model.model_id.slice(6), model.name]), pickerModels);
  const settings = parse(readFileSync(new URL("../../../configs/settings.toml", import.meta.url), "utf8"));
  assert.equal(settings.model.filter(item => item.model_id.startsWith("codex/")).length, 0);
  assert.equal(settings.active_model, "gpt-5.6-sol");
  assert.ok(pickerModels.filter(([id]) => isResponsesLiteModel(id)).length >= 3);
});

test("compaction test model forwards to GPT-5.6 Luna without changing its model budget", () => {
  assert.equal(upstreamModelId(CODEX_COMPACTION_TEST_MODEL_ID), CODEX_COMPACTION_TEST_UPSTREAM_MODEL_ID);
  const wire = toCodexRequest({ model: CODEX_COMPACTION_TEST_MODEL_ID,
    input: "test", stream: true, tool_choice: "none" });
  assert.equal(wire.model, "gpt-5.6-luna");
  const models = extensionModels();
  const limited = models.find(model => model.model_id === CODEX_COMPACTION_TEST_MODEL_ID);
  const actualLuna = models.find(model => model.model_id === "codex/gpt-5.6-luna");
  assert.ok(limited);
  assert.equal(limited.name, "gpt_test_compaction");
  assert.equal(limited.context_limit, 20000);
  assert.equal(limited.compact_threshold, 16000);
  assert.equal(actualLuna.context_limit, 872000, "The real Luna model must not be limited");
});
