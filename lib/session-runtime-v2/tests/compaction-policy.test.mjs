import assert from "node:assert/strict";
import test from "node:test";
import { readFile, mkdtemp, writeFile, rm } from "node:fs/promises";
import { resolve, join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { parse, stringify } from "smol-toml";
import { sessionModel } from "../dist/index.js";
import { registerSession } from "../dist/commands.js";

const root = resolve(import.meta.dirname, "../../..");
const runtimePath = resolve(root, "configs/runtimev2.toml");

test("per-model transcript policy maps from TOML and extension override through the wire", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-compaction-policy-"));
  try {
    const runtime = parse(await readFile(runtimePath, "utf8"));
    runtime.runtime.tool_definitions.path = resolve(dirname(runtimePath), runtime.runtime.tool_definitions.path);
    for (const entry of Object.values(runtime.runtime.tool_groups))
      entry.path = resolve(dirname(runtimePath), entry.path);
    const temporaryRuntime = join(directory, "runtimev2.toml");
    await writeFile(temporaryRuntime, stringify(runtime));
    await writeFile(join(directory, "providers.toml"),
      await readFile(resolve(root, "configs/providers.toml"), "utf8"));
    const source = parse(await readFile(resolve(root, "configs/settings.toml"), "utf8"));
    const model = { ...source.model[0], compaction_prompt_path: resolve(root, "COMPACTION.md") };
    const base = { workspace_path: root, runtime_config_path: temporaryRuntime, model_id: model.model_id };
    for (const transcript of [undefined, true, false]) {
      const selected = { ...model };
      if (transcript === undefined) delete selected.transcript;
      else selected.transcript = transcript;
      await writeFile(join(directory, "settings.toml"), stringify({ active_model: model.model_id, model: [selected] }));
      for (const input of [base, { ...base, model_override: {
        ...selected, transport_id: "http_sse",
      } }]) {
        const built = await sessionModel.buildSessionConfig({ ...input,
          history: [], session_current: { messages: [] } });
        assert.equal(built.error, null, JSON.stringify(built.error));
        assert.equal(built.value.model.transcript, transcript ?? true);
        assert.equal(built.value.model.reasoning_effort, selected.reasoning_effort);
        const wire = registerSession(1, built.value);
        assert.equal(wire.error, null, JSON.stringify(wire.error));
        assert.equal(wire.value[2].model.transcript, transcript ?? true);
        const continued = registerSession(1, { ...built.value, context: {
          ...built.value.context, previous_request_context_usage: 477400,
          previous_history_message_count: 12, previous_history_fingerprint: "a".repeat(64),
        } });
        assert.equal(continued.error, null, JSON.stringify(continued.error));
        assert.equal(continued.value[2].context.previous_request_context_usage, 477400n);
        assert.equal(continued.value[2].context.previous_history_message_count, 12n);
        assert.equal(continued.value[2].context.previous_history_fingerprint, "a".repeat(64));
        const invalidPrevious = registerSession(1, { ...built.value, context: {
          ...built.value.context, previous_request_context_usage: -1,
          previous_history_message_count: 12, previous_history_fingerprint: "a".repeat(64),
        } });
        assert.equal(invalidPrevious.error?.data[0]?.field,
          "context.previous_request_context_usage");
        const withoutProof = registerSession(1, { ...built.value, context: {
          ...built.value.context, previous_request_context_usage: 477400,
        } });
        assert.equal(withoutProof.error?.data[0]?.field,
          "context.previous_history_fingerprint");
        const invalidWire = registerSession(1, { ...built.value,
          model: { ...built.value.model, transcript: "false" } });
        assert.equal(invalidWire.error?.data[0]?.field, "model.transcript");
      }
    }
    for (const transcript of ["false", 0, null, {}]) {
      const invalid = await sessionModel.mapStaticConfig({ ...base,
        model_override: { ...model, transcript, transport_id: "http_sse" } });
      assert.equal(invalid.value, null);
      assert.match(JSON.stringify(invalid.error), /model.transcript must be a boolean/);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("shipped static models explicitly select native-context compaction", async () => {
  const settings = parse(await readFile(resolve(root, "configs/settings.toml"), "utf8"));
  for (const model of settings.model) {
    assert.equal(model.transcript, false, model.model_id);
    const mapped = await sessionModel.mapStaticConfig({ workspace_path: root,
      runtime_config_path: runtimePath, model_id: model.model_id });
    assert.equal(mapped.error, null, JSON.stringify(mapped.error));
    assert.equal(mapped.value.model.transcript, false);
  }
});
