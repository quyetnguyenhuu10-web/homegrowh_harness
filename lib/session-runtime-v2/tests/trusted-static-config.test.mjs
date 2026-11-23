import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { sessionModel, sessionRuntime } from "../dist/index.js";

const root = resolve(import.meta.dirname, "../../..");
const runtimePath = resolve(root, "configs/runtimev2.toml");
const unavailableRuntimePath = resolve(root, "configs/nonexistent-trusted-static-runtime.toml");

async function snapshot() {
    const active = await sessionModel.getActiveModel(runtimePath);
    assert.equal(active.error, null, JSON.stringify(active.error));
    const base = { workspace_path: root, runtime_config_path: runtimePath,
        model_id: active.value.model_id };
    const mapped = await sessionModel.mapStaticConfig(base);
    assert.equal(mapped.error, null, JSON.stringify(mapped.error));
    return { base, mapped: mapped.value };
}

test("trusted static_config builds a per-Send Session without opening runtime/settings files", async () => {
    const { base, mapped } = await snapshot();
    // The selected config is already resolved by the caller; no config file
    // exists at this path, including settings.toml alongside it.
    const static_config = {
        ...mapped,
        model: { ...mapped.model, multimodal: [] },
        protocol: { ...mapped.protocol, include_thinking_in_history: false },
        runtime: { ...mapped.runtime, runtime_path: unavailableRuntimePath },
    };
    const input = { ...base, runtime_config_path: unavailableRuntimePath,
        static_config,
        history: [
            { role: "assistant", reasoning: "private reasoning" },
            { role: "assistant", content: "answer" },
        ],
        session_current: { messages: [{ role: "user", content: "next question" }] },
    };
    for (const run of [
        () => sessionModel.buildSessionConfig(input),
        () => sessionRuntime.invoke("build_session_config", input),
    ]) {
        const result = await run();
        assert.equal(result.error, null, JSON.stringify(result.error));
        assert.equal(result.value.model.id, base.model_id);
        assert.equal(result.value.runtime.runtime_path, unavailableRuntimePath);
        assert.deepEqual(result.value.conversation.history, [{ role: "assistant", content: "answer" }]);
        assert.deepEqual(result.value.conversation.current, input.session_current);
        assert.equal(result.value.conversation.compaction_prompt, static_config.conversation.compaction_prompt);
    }
    assert.equal(Object.hasOwn(static_config.conversation, "history"), false,
        "Building current history must not modify the caller-owned static snapshot");

    // Standalone use still selects from the original config files.
    const standalone = await sessionModel.buildSessionConfig({ ...input,
        static_config: undefined, runtime_config_path: runtimePath });
    assert.equal(standalone.error, null, JSON.stringify(standalone.error));
    assert.equal(standalone.value.model.id, base.model_id);
    const missing = await sessionModel.buildSessionConfig({ ...input, static_config: undefined });
    assert.equal(missing.error?.operation, "map_static_config");
    assert.equal(missing.error?.type, "configuration_error");
});

test("trusted static_config rejects invalid identities and native schema before history projection", async () => {
    const { base, mapped } = await snapshot();
    const input = { ...base, static_config: mapped, history: [],
        session_current: { messages: [{ role: "user", content: "hello" }] } };
    const cases = [
        ["missing groups", { model: mapped.model }],
        ["wrong model", { ...mapped, model: { ...mapped.model, id: "different-model" } }],
        ["injected native workspace", { ...mapped, runtime: { ...mapped.runtime, workspace_path: "wrong-workspace" } }],
        ["wrong runtime policy", { ...mapped, runtime: { ...mapped.runtime, runtime_path: unavailableRuntimePath } }],
        ["malformed provider", { ...mapped, model: { ...mapped.model, transport_id: "unknown" } }],
        ["duplicate modalities", { ...mapped, model: { ...mapped.model, multimodal: ["image", "image"] } }],
        ["invalid thinking policy", { ...mapped, protocol: { ...mapped.protocol, include_thinking_in_history: "yes" } }],
        ["invalid tool timeout", { ...mapped, tools: { ...mapped.tools, result_timeout_ms: 0 } }],
        ["invalid session timeout", { ...mapped, runtime: { ...mapped.runtime, session_timeout_ms: 0 } }],
        ["missing compaction prompt", { ...mapped, conversation: {} }],
        ["spoofed history", { ...mapped, conversation: { ...mapped.conversation, history: [] } }],
        ["extra group", { ...mapped, unknown_group: {} }],
    ];
    for (const [description, static_config] of cases) {
        const result = await sessionModel.buildSessionConfig({ ...input, static_config });
        assert.equal(result.value, null, description);
        assert.equal(result.error?.operation, "build_session_config", description);
        assert.equal(result.error?.type, "validation_error", description);
        assert.deepEqual(Object.keys(result.error).sort(),
            ["source", "operation", "type", "message", "data", "causes"].sort(), description);
    }
    for (const session_current of [{}, { messages: null }]) {
        const result = await sessionModel.buildSessionConfig({ ...input, session_current });
        assert.equal(result.error?.type, "validation_error");
        assert.equal(result.error?.operation, "build_session_config");
    }
});
