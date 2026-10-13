import assert from "node:assert/strict";
import test from "node:test";

import { registerSession } from "../dist/commands.js";
import { errorOf, valueOf } from "./support.mjs";

const config = {
    model: {
        id: "gpt-5.6-sol",
        url: "https://api.openai.com/v1/responses",
        credential_signature: "openai/default",
        reasoning_effort: "medium",
    },
    protocol: {
        registry_path: "D:/homegrowh_harness/configs/model_protocol.json",
        include_thinking_in_history: false,
    },
    conversation: { history: [], current: { messages: [] }, context_prompt: "", compaction_prompt: "" },
    tools: { definitions: [], result_timeout_ms: -1 },
    context: { limit_tokens: 1000000, compact_threshold_tokens: 800000 },
    runtime: {
        workspace_path: "D:/workspace", settings_path: "D:/runtime.toml",
        filesystem_access: "read_only", network_access: "none",
        workspace_registry_mode: "reconcile", session_timeout_ms: -1,
    },
};

test("SessionConfig V2 is encoded without a provider or endpoint selector", () => {
    const command = valueOf(registerSession(1, config, true));
    assert.equal(command[0], 1n);
    assert.equal(command[1], 1);
    const wire = command[2];
    assert.equal(wire.model.reasoning_effort, "medium");
    assert.equal(wire.protocol.include_thinking_in_history, false);
    assert.equal(wire.model.url, config.model.url);
    assert.equal(wire.context.limit_tokens, 1000000n);
    assert.equal(wire.context.compact_threshold_tokens, 800000n);
    assert.equal(wire.runtime.apply, true);
    assert.equal("provider" in wire, false);
    assert.equal("endpoint" in wire, false);
});

test("SessionConfig V2 omits effort when absent and rejects malformed inputs", () => {
    const noEffort = { ...config, model: { id: config.model.id,
        url: config.model.url, credential_signature: config.model.credential_signature } };
    assert.equal("reasoning_effort" in valueOf(registerSession(2, noEffort, false))[2].model, false);
    assert.equal(valueOf(registerSession(2, noEffort, false))[2].runtime.apply, false);
    assert.equal(errorOf(registerSession(3, {
        ...config, model: { ...config.model, reasoning_effort: 123 },
    }, true)).operation, "register_session");
    assert.equal(errorOf(registerSession(4, {
        ...config, context: { ...config.context, limit_tokens: -1 },
    }, true)).operation, "register_session");
    assert.equal(errorOf(registerSession(5, {
        ...config, protocol: { ...config.protocol, include_thinking_in_history: "false" },
    }, true)).operation, "register_session");
});

test("thinking-history flag is optional, and true is not a requirement for thinking data", () => {
    const noPolicy = { ...config, protocol: { registry_path: config.protocol.registry_path } };
    const command = valueOf(registerSession(6, noPolicy, false));
    assert.equal("include_thinking_in_history" in command[2].protocol, false);
    const noReasoning = { ...config, conversation: {
        ...config.conversation, history: [{ role: "assistant", content: "normal text" }],
    }, protocol: { ...config.protocol, include_thinking_in_history: true } };
    const enabled = valueOf(registerSession(7, noReasoning, false));
    assert.equal(enabled[2].protocol.include_thinking_in_history, true);
    assert.deepEqual(enabled[2].conversation.history, noReasoning.conversation.history);
});
