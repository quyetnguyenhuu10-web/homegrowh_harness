import assert from "node:assert/strict";
import test from "node:test";
import {
    uint64, registerSession, declareRequest, closeSession,
    startRequest, requestStatus, approveTool, completeRequest,
} from "../dist/commands.js";
import { errorOf, valueOf } from "./support.mjs";

test("all command builders preserve the wire tuples inside Result", () => {
    const builders = [[declareRequest, 2], [closeSession, 8], [startRequest, 9], [requestStatus, 10]];
    for (const [builder, opcode] of builders) {
        assert.deepEqual(valueOf(builder(42)), [42n, opcode]);
        assert.deepEqual(valueOf(builder(42n)), [42n, opcode]);
    }
    const config = { context_limit: 100, compact_threshold: 60n, refresh_workspace: "reconcile", arbitrary: { original: true } };
    assert.deepEqual(valueOf(registerSession(1, config)), [1n, 1, {
        ...config, context_limit: 100n, compact_threshold: 60n,
    }]);
    assert.equal(valueOf(registerSession(1, { ...config, compact_threshold: 0 }))[2].compact_threshold, 0n);
});

test("registration preserves both registry modes and rejects booleans and unsupported values", () => {
    const config = { context_limit: 100, compact_threshold: 60 };
    for (const mode of ["refresh", "reconcile"]) {
        assert.equal(valueOf(registerSession(1, { ...config, refresh_workspace: mode }))[2].refresh_workspace, mode);
    }
    for (const value of [true, false, "reuse", "true", "false", "", "REFRESH", null, undefined, 1, {}]) {
        const error = errorOf(registerSession(1, { ...config, refresh_workspace: value }));
        assert.equal(error.source, "session_api");
        assert.equal(error.operation, "register_session");
        assert.equal(error.type, "validation_error");
        assert.deepEqual(error.data, [{ field: "refresh_workspace", value: value ?? null }]);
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
    for (const builder of [declareRequest, closeSession, startRequest, requestStatus]) {
        assert.equal(errorOf(builder(0)).data[0].field, "command_id");
    }
});

test("register forwards validation context and captures native config accessor errors", () => {
    const config = { context_limit: 100, compact_threshold: -1 };
    assert.equal(errorOf(registerSession(1, config)).data[0].field, "compact_threshold");
    const original = Object.assign(new TypeError("original accessor message"), { code: "ORIGINAL_CODE", path: "original-path" });
    const accessor = { get context_limit() { throw original; } };
    const error = errorOf(registerSession(1, accessor));
    assert.equal(error.message, original.message);
    assert.ok(error.data.some(data => data.code === original.code && data.stack === original.stack));
});
