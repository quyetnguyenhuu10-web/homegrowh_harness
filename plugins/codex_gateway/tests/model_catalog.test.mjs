import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { upstreamModelId, isResponsesLiteModel } from "../src/request.mjs";

// LLM entries in 9Router's Codex registry as checked on 2026-10-11.
// Image-service entries intentionally do not belong in the HH chat model picker.
const registryIds = [
  "gpt-6.1-sol", "gpt-6-astra", "gpt-6-astra[1m]",
  "gpt-6-sol", "gpt-6-sol[1m]", "gpt-6-luna", "gpt-6-luna[1m]",
  "gpt-5.6-sol", "gpt-5.6-sol[1m]", "gpt-5.6-sol-review",
  "gpt-5.6-terra", "gpt-5.6-terra[1m]", "gpt-5.6-terra-review",
  "gpt-5.6-luna", "gpt-5.6-luna[1m]", "gpt-5.6-luna-review",
  "gpt-5.5", "gpt-5.5-review", "gpt-daybreak-blue-latest",
  "gpt-reserve", "codex-auto-review",
];

test("Every Codex LLM registry entry has one HH model using one URL and key", () => {
  const settings = readFileSync(
    fileURLToPath(new URL("../../../configs/settings.toml", import.meta.url)), "utf8",
  );
  const codexModels = settings.split("[[model]]").slice(1)
    .filter((block) => block.includes('credential_id = "codex-gateway/local"'));
  assert.equal(codexModels.length, registryIds.length);
  const found = codexModels.map((block) => {
    assert.match(block, /active_endpoint = "http:\/\/127\.0\.0\.1:20128\/v1\/responses"/);
    assert.match(block, /credential_id = "codex-gateway\/local"/);
    const id = block.match(/^model_id = "codex\/([^"]+)"$/m)?.[1];
    assert.ok(id, "Expected one Codex model id");
    assert.ok(upstreamModelId("codex/" + id));
    const limit = Number(block.match(/^context_limit = (\d+)$/m)?.[1]);
    const threshold = Number(block.match(/^compact_threshold = (\d+)$/m)?.[1]);
    assert.ok(limit > threshold && threshold > 0);
    return id;
  });
  assert.deepEqual(new Set(found), new Set(registryIds));
  assert.ok(registryIds.filter((id) => isResponsesLiteModel(id)).length >= 3);
});
