import assert from "node:assert/strict";
import test from "node:test";
import {
    uint64, registerSession, declareRequest, closeSession,
    startRequest, requestStatus, approveTool, completeRequest,
} from "../dist/commands.js";
import { errorOf, valueOf } from "./support.mjs";

const permissions = { read_only: [], read_write: [], network: "none" };
const entry = config => ({ ...config, sandbox_config: permissions });
const workspace = overrides => ({ path: "explicit/workspace", filesystem_access: "read_write", network_access: "none", registry_mode: "refresh", ...overrides });

test("all command builders preserve the wire tuples inside Result", () => {
    const builders = [[declareRequest, 2], [startRequest, 9], [requestStatus, 10]];
    for (const [builder, opcode] of builders) {
        assert.deepEqual(valueOf(builder(42, 0)), [42n, opcode, { session_id: 0n }]);
        assert.deepEqual(valueOf(builder(42n, 7n)), [42n, opcode, { session_id: 7n }]);
    }
    assert.deepEqual(valueOf(closeSession(42)), [42n, 8]);
    const session = { context_limit: 100, compact_threshold: 60n, arbitrary: { original: true } };
    const config = { sessions: [entry(session), entry({ ...session, context_limit: 200n, compact_threshold: 0 })], workspaces: [] };
    assert.deepEqual(valueOf(registerSession(1, config)), [1n, 1, {
        sessions: [entry({ ...session, context_limit: 100n }), entry({ ...session, context_limit: 200n, compact_threshold: 0n })],
        workspaces: [],
    }]);
    assert.equal(config.sessions[0].context_limit, 100, "encoder must leave the caller input intact");
});

test("registration preserves both registry modes and rejects booleans and unsupported values", () => {
    const config = { sessions: [entry({ context_limit: 100, compact_threshold: 60 })], workspaces: [] };
    for (const mode of ["refresh", "reconcile"]) {
        const policy = workspace({ filesystem_access: "read_only", network_access: "internet_client", registry_mode: mode });
        assert.deepEqual(valueOf(registerSession(1, { ...config, workspaces: [policy] }))[2].workspaces, [policy]);
    }
    for (const value of [true, false, "reuse", "true", "false", "", "REFRESH", null, undefined, 1, {}]) {
        const error = errorOf(registerSession(1, { ...config,
            workspaces: [workspace({ registry_mode: value })] }));
        assert.equal(error.source, "session_api");
        assert.equal(error.operation, "register_session");
        assert.equal(error.type, "validation_error");
        assert.deepEqual(error.data, [{ field: "workspaces[0].registry_mode", value: value ?? null }]);
        assert.deepEqual(error.causes, []);
    }
});

test("registration preserves requested sandbox permissions and never infers workspace registrations", () => {
    const session = { context_limit: 100, compact_threshold: 60,
        sandbox_config: { read_only: [], read_write: ["not-registered"], network: "internet_client" } };
    assert.deepEqual(valueOf(registerSession(1, { sessions: [session], workspaces: [] }))[2].workspaces, []);
    assert.deepEqual(valueOf(registerSession(1, { sessions: [session], workspaces: [workspace({ network_access: "none" })] }))[2]
        .sessions[0].sandbox_config, session.sandbox_config, "workspace network must not gate the Session request");
    for (const [config, field] of [[session, "sessions"], [{ sessions: [], workspaces: [] }, "sessions"],
        [{ sessions: [session] }, "workspaces"], [{ sessions: [null], workspaces: [] }, "sessions[0]"],
        [{ sessions: [session], workspaces: [null] }, "workspaces[0]"],
        [{ sessions: [{ context_limit: 100, compact_threshold: 60 }], workspaces: [] }, "sessions[0].sandbox_config"],
        [{ sessions: [{ config: session, requested_permissions: permissions }], workspaces: [] }, "sessions[0].config"],
        [{ sessions: [session], workspaces: [workspace({ path: "" })] }, "workspaces[0].path"],
        [{ sessions: [session], workspaces: [workspace({ filesystem_access: "default" })] }, "workspaces[0].filesystem_access"],
        [{ sessions: [session], workspaces: [workspace({ network_access: "unknown" })] }, "workspaces[0].network_access"],
        [{ sessions: [session], workspaces: [workspace({ access: "read_write" })] }, "workspaces[0].access"]]) {
        assert.equal(errorOf(registerSession(1, config)).data[0].field, field);
    }
    for (const field of ["workspace_registry_mode", "refresh_workspace", "config", "requested_permissions"]) {
        assert.equal(errorOf(registerSession(1, { sessions: [{ ...session, [field]: "refresh" }], workspaces: [] }))
            .data[0].field, `sessions[0].${field}`);
    }
    for (const [field, value] of [["read_only", [""]], ["read_write", undefined], ["network", "unknown"]]) {
        assert.equal(errorOf(registerSession(1, { sessions: [{ ...session, sandbox_config: { ...session.sandbox_config, [field]: value } }], workspaces: [] }))
            .data[0].field, `sessions[0].sandbox_config.${field}`);
    }
});

test("streaming control builders carry an explicit turn and one tool permit", () => {
    assert.deepEqual(valueOf(startRequest(9, 1)), [9n, 9, { session_id: 1n }]);
    assert.deepEqual(valueOf(requestStatus(10, 1)), [10n, 10, { session_id: 1n }]);
    assert.deepEqual(valueOf(approveTool(11, 1, 9, 0)), [11n, 11, { session_id: 1n, turn_id: 9n, tool_index: 0n }]);
    assert.deepEqual(valueOf(completeRequest(12, 1, 9)), [12n, 12, { session_id: 1n, turn_id: 9n }]);
    assert.equal(errorOf(approveTool(1, 0, 0, 0)).data[0].field, "turn_id");
    assert.equal(errorOf(approveTool(1, 0, 1, -1)).data[0].field, "tool_index");
    assert.equal(errorOf(completeRequest(1, 0, 0)).data[0].field, "turn_id");
    assert.equal(errorOf(startRequest(0)).data[0].field, "command_id");
    assert.equal(errorOf(requestStatus(0)).data[0].field, "command_id");
    for (const builder of [declareRequest, startRequest, requestStatus, approveTool, completeRequest]) {
        assert.equal(errorOf(builder(1)).data[0].field, "session_id");
        assert.equal(errorOf(builder(1, -1)).data[0].field, "session_id");
    }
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
    const config = { sessions: [entry({ context_limit: 100, compact_threshold: -1 })], workspaces: [] };
    assert.equal(errorOf(registerSession(1, config)).data[0].field, "sessions[0].compact_threshold");
    const original = Object.assign(new TypeError("original accessor message"), { code: "ORIGINAL_CODE", path: "original-path" });
    const accessor = { sandbox_config: permissions, get context_limit() { throw original; } };
    const error = errorOf(registerSession(1, { sessions: [accessor], workspaces: [] }));
    assert.equal(error.message, original.message);
    assert.ok(error.data.some(data => data.code === original.code && data.stack === original.stack));
});
