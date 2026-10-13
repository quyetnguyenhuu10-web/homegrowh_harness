import assert from "node:assert/strict";
import test from "node:test";
import {
    uint64, registerSession, declareRequest, closeSession, cancelSession,
    startRequest, requestStatus, approveTool, completeRequest,
} from "../dist/commands.js";
import { errorOf, valueOf } from "./support.mjs";

// HH-V2-LEGACY-20261010: only the nested SessionConfigV2 is supported.
const config = {
    model: { id: "fixture", url: "https://api.openai.com/v1/responses", credential_signature: "fixture" },
    protocol: { registry_path: "protocol.json" },
    conversation: { history: [], current: { messages: [] }, compaction_prompt: "" },
    tools: { definitions: [], result_timeout_ms: 1000 },
    context: { limit_tokens: 100, compact_threshold_tokens: 60n },
    runtime: {
        workspace_path: ".", settings_path: "runtime.toml",
        filesystem_access: "read_write", network_access: "none",
        workspace_registry_mode: "reconcile", session_timeout_ms: -1,
    },
};

test("all command builders preserve the wire tuples inside Result", () => {
    const builders = [[declareRequest, 2], [closeSession, 8], [startRequest, 9], [requestStatus, 10], [cancelSession, 13]];
    for (const [builder, opcode] of builders) {
        assert.deepEqual(valueOf(builder(42)), [42n, opcode]);
        assert.deepEqual(valueOf(builder(42n)), [42n, opcode]);
    }
    assert.deepEqual(valueOf(registerSession(1, config, true)), [1n, 1, {
        ...config,
        context: { limit_tokens: 100n, compact_threshold_tokens: 60n },
        runtime: { ...config.runtime, apply: true },
    }]);
    assert.equal(valueOf(registerSession(1, {
        ...config, context: { ...config.context, compact_threshold_tokens: 0 },
    }, false))[2].context.compact_threshold_tokens, 0n);
});

test("registration preserves both registry modes and rejects booleans and unsupported values", () => {
    for (const mode of ["refresh", "reconcile"]) {
        assert.equal(valueOf(registerSession(1, {
            ...config, runtime: { ...config.runtime, workspace_registry_mode: mode },
        }, true))[2].runtime.workspace_registry_mode, mode);
    }
    for (const value of [true, false, "reuse", "true", "false", "", "REFRESH", null, undefined, 1, {}]) {
        const error = errorOf(registerSession(1, {
            ...config, runtime: { ...config.runtime, workspace_registry_mode: value },
        }, true));
        assert.equal(error.source, "session_api");
        assert.equal(error.operation, "register_session");
        assert.equal(error.type, "validation_error");
        assert.equal(error.data[0].field, "runtime");
        assert.equal(error.data[0].value.workspace_registry_mode, value);
        assert.deepEqual(error.causes, []);
    }
});

test("streaming control builders carry an explicit turn and one tool permit", () => {
    assert.deepEqual(valueOf(startRequest(9)), [9n, 9]);
    assert.deepEqual(valueOf(requestStatus(10)), [10n, 10]);
    assert.deepEqual(valueOf(approveTool(11, 9, 0)), [11n, 11, { turn_id: 9n, tool_index: 0n }]);
    assert.deepEqual(valueOf(completeRequest(12, 9)), [12n, 12, { turn_id: 9n }]);
    assert.equal(errorOf(approveTool(1, 0, 0)).data[0].field, "turn_id");
    assert.equal(errorOf(approveTool(1, 1, -1)).data[0].field, "tool_index");
    assert.equal(errorOf(completeRequest(1, 0)).data[0].field, "turn_id");
    assert.equal(errorOf(startRequest(0)).data[0].field, "command_id");
    assert.equal(errorOf(requestStatus(0)).data[0].field, "command_id");
});

test("uint64 rejects lossy, negative, fractional and out-of-range identifiers", () => {
    assert.equal(valueOf(uint64(0)), 0n);
    assert.equal(valueOf(uint64((1n << 64n) - 1n)), (1n << 64n) - 1n);
    for (const value of [-1, -1n, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, 1n << 64n, "42", null]) {
        const error = errorOf(uint64(value));
        assert.equal(error.type, "validation_error");
        assert.equal(error.operation, "uint64");
    }
    for (const builder of [declareRequest, closeSession, startRequest, requestStatus, cancelSession]) {
        assert.equal(errorOf(builder(0)).data[0].field, "command_id");
    }
});

test("register reports exact validation fields", () => {
    assert.equal(errorOf(registerSession(1, {
        ...config, context: { ...config.context, compact_threshold_tokens: -1 },
    }, true)).data[0].field, "context.compact_threshold_tokens");
    assert.equal(errorOf(registerSession(1, {
        credential_signature: "legacy", provider: "openai", endpoint: "https://example.test",
    }, true)).data[0].field, "model");
});
