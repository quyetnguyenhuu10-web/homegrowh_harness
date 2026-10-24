import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";
import { upstreamModelId, isResponsesLiteModel } from "../src/request.mjs";
import { extensionModels, CODEX_MODEL_SELECTION } from "../src/models.mjs";

// Curated user-facing selection, matching the seven models in the Desktop picker.
// This is NOT the authenticated Codex App Server's supported-model guarantee.
const pickerModels = [
  ["gpt-6.1-sol", "GPT-6.1 Sol"],
  ["gpt-6-astra", "GPT-6 Astra"],
  ["gpt-6-sol", "GPT-6 Sol"],
  ["gpt-6-luna", "GPT-6 Luna"],
  ["gpt-5.6-sol", "GPT-5.6 Sol"],
  ["gpt-5.6-terra", "GPT-5.6 Terra"],
  ["gpt-5.6-luna", "GPT-5.6 Luna"],
];

test("GPT-6.1 Sol reasoning choices pass the selected localhost protocol", () => {
  const registry = JSON.parse(readFileSync(new URL("../../../configs/model_protocol.json", import.meta.url), "utf8"));
  const model = extensionModels().find(item => item.model_id === "codex/gpt-6.1-sol");
  const endpoint = new URL(model.active_endpoint);
  const routes = registry.routes.filter(route => route.url === endpoint.href
    || route.host === endpoint.hostname && endpoint.pathname.endsWith(route.suffix));
  assert.equal(routes.length, 1);
  const mapping = registry.protocols[routes[0].protocol].reasoning_effort;
  assert.deepEqual(mapping.path, ["reasoning", "effort"]);
  assert.deepEqual(model.reasoning_efforts, ["low", "medium", "high", "xhigh", "max", "ultra"]);
  for (const effort of model.reasoning_efforts) {
    assert.ok(mapping.allowed.includes(effort), `native protocol must admit ${effort}`);
  }
});

test("Codex extension itself owns exactly seven requested model definitions in RAM", () => {
  const codexModels = extensionModels();
  assert.equal(codexModels.length, pickerModels.length);
  const found = codexModels.map(model => {
    assert.equal(model.active_endpoint, "http://127.0.0.1:20128/v1/responses");
    assert.equal(model.credential_id, "codex-gateway/local");
    const id = model.model_id.slice("codex/".length);
    assert.ok(upstreamModelId(model.model_id));
    // Codex Desktop's max-context budget; API's full 1.05M capability is separate.
    assert.equal(model.context_limit, 872000, `${id} must expose the selected Codex 872K ceiling`);
    assert.equal(model.compact_threshold, 697600, `${id} must reserve 20% before compaction`);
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
