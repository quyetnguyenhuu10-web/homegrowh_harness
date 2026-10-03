import assert from "node:assert/strict";
import test from "node:test";
import { eventError, isErrorEvent, parseEvent } from "../dist/events.js";
import { normalizeError } from "../dist/error.js";
import { errorOf, hhError, nativeError, valueOf, wire } from "./support.mjs";

test("EventPort retains the original error only in data.error with event metadata outside", () => {
    const error = hhError();
    const raw = wire("command_failed", { error }, "sessions", 4);
    const event = valueOf(parseEvent(raw));
    assert.equal(event.data, raw[6]);
    assert.equal(eventError(event), error);
    assert.equal(event.sequence, raw[0]);
    assert.equal(event.timestamp_ms, raw[1]);
    assert.ok(isErrorEvent(event));
    for (const field of ["error", "code", "status_code", "body", "stack", "operation", "raw", "error_source"]) {
        assert.equal(Object.hasOwn(event, field), false);
    }
    assert.deepEqual(event.references, [{ type: "runtime", value: "example" }]);
    assert.equal(Object.hasOwn(error, "primary"), false);
    assert.equal(Object.hasOwn(error, "secondary"), false);
});

for (const [source, type, kind] of [
    ["provider", "http_error", "provider_http_error"],
    ["provider", "failed", "provider_failed"],
    ["sessions", "failed", "session_failed"],
    ["sessions", "secondary_error", "session_secondary_error"],
    ["session_runtime", "runtime_failed", "runtime_failed"],
    ["session_runtime", "protocol_error", "protocol_error"],
]) {
    test(`${source}.${type} retains the same HHError without copying payload fields onto the event`, () => {
        const error = hhError();
        const event = valueOf(parseEvent(wire(type, { error }, source, 4)));
        assert.equal(event.kind, kind);
        assert.equal(eventError(event), error);
        assert.equal(event.status_code, undefined);
    });
}

test("request_failed preserves its turn id and the original error tree", () => {
    const original = hhError();
    original.causes.push(hhError());
    const raw = wire("request_failed", { turn_id: 17n, error: original }, "sessions", 4);
    const event = valueOf(parseEvent(raw));
    assert.equal(event.type, "request_failed");
    assert.equal(event.data.turn_id, 17n);
    assert.equal(eventError(event), original);
    assert.equal(event.data, raw[6]);
    assert.ok(isErrorEvent(event));
});

test("generic Session/provider events lift session_id from EventPort references", () => {
    const raw = wire("tool_ready", { turn_id: 7n, tool_index: 0n, tool_call: {} }, "sessions", 2);
    raw[5].push(["session_id", "12"]);
    const event = valueOf(parseEvent(raw));
    assert.equal(event.session_id, 12n);
    assert.equal(event.type, "tool_ready");
});

test("command success and failure retain command correlation and authoritative result/error", () => {
    const result = { original: [1, 2] };
    const successEvent = valueOf(parseEvent(wire("command_finished", { command_id: 12n, session_id: 0n, state: "request", result })));
    assert.equal(successEvent.command_id, 12n);
    assert.equal(successEvent.session_id, 0n);
    assert.equal(successEvent.result, result);
    const error = hhError();
    const failedEvent = valueOf(parseEvent(wire("command_failed", { command_id: 12n, session_id: 1n, error }, "session_runtime", 4)));
    assert.equal(failedEvent.command_id, 12n);
    assert.equal(failedEvent.session_id, 1n);
    assert.equal(eventError(failedEvent), error);
});

test("registrar notifications retain the session selector and the original workspace error", () => {
    const ready = valueOf(parseEvent(wire("session_ready", { session_id: 0n, state: "request", workspace_path: "workspace" })));
    assert.equal(ready.kind, "session_ready");
    assert.equal(ready.session_id, 0n);
    assert.equal(ready.state, "request");
    const original = hhError();
    const failed = valueOf(parseEvent(wire("session_registration_failed", { session_id: 1n, error: original }, "session_runtime", 4)));
    assert.equal(failed.kind, "session_registration_failed");
    const workspace = { path: "unrelated", filesystem_access: "read_only", error: original };
    const workspaceFailure = valueOf(parseEvent(wire("workspace_registration_failed", workspace, "session_runtime", 4)));
    assert.equal(workspaceFailure.kind, "workspace_registration_failed");
    assert.equal(workspaceFailure.session_id, undefined);
    assert.equal(workspaceFailure.data.error, original);
    assert.equal(workspaceFailure.data, workspace);
    assert.equal(failed.session_id, 1n);
    assert.equal(eventError(failed), original);
});

for (const [label, raw, path] of [
    ["wire length", [], ""],
    ["uint64 overflow", wire().with(0, 1n << 64n), "sequence"],
    ["unsafe integer", wire().with(1, Number.MAX_SAFE_INTEGER + 1), "timestamp_ms"],
    ["reference tuple", wire().with(5, [["runtime"]]), "references[0]"],
    ["legacy provider payload", wire("http_error", { status_code: 429, body: "original" }, "provider", 4), "data.error"],
    ["error data object", wire("runtime_failed", { error: { message: "legacy" } }, "session_runtime", 4), "data.error"],
    ["non-array error data", wire("runtime_failed", { error: { ...hhError(), data: {} } }, "session_runtime", 4), "data.error"],
    ["singular error cause", wire("runtime_failed", { error: { ...hhError(), cause: hhError() } }, "session_runtime", 4), "data.error"],
    ["missing command state", wire("command_finished", { command_id: 1n }), "data.state"],
    ["missing command result", wire("command_finished", { command_id: 1n, state: "ready" }), "data.result"],
    ["missing command id", wire("command_failed", { error: hhError() }, "session_runtime", 4), "data.command_id"],
    ["negative session selector", wire("command_finished", { command_id: 1n, session_id: -1, state: "request", result: {} }), "data.session_id"],
    ["missing registration selector", wire("session_ready", { state: "request", workspace_path: "workspace" }), "data.session_id"],
    ["missing ready workspace", wire("session_ready", { session_id: 0, state: "request" }), "data.workspace_path"],
    ["incorrect ready state", wire("session_ready", { session_id: 0, state: "registering", workspace_path: "workspace" }), "data.state"],
    ["missing workspace failure path", wire("workspace_registration_failed", { filesystem_access: "read_only", error: hhError() }), "data.path"],
    ["incorrect workspace failure access", wire("workspace_registration_failed", { path: "workspace", filesystem_access: "default", error: hhError() }), "data.filesystem_access"],
]) {
    test(`invalid ${label} returns HHError with the original packet and validation location`, () => {
        const error = errorOf(parseEvent(raw));
        assert.equal(error.operation, "parse_event");
        assert.equal(error.type, "protocol_error");
        assert.equal(error.data[0].raw, raw);
        assert.equal(error.data[0].schema_errors[0].path, path);
    });
}

test("native exception details and cause trees remain structured", () => {
    const leaf = hhError();
    const original = new AggregateError([nativeError(), leaf], "multiple original failures");
    const error = normalizeError(original, "open_runtime", "system_error");
    assert.equal(error.causes.length, 2);
    assert.equal(error.causes[1], leaf);
    assert.ok(error.causes[0].data.some(data => data.code === "ENOENT" && typeof data.stack === "string"));
    assert.equal(normalizeError(error, "invoke", "dependency_error"), error);
    assert.deepEqual(JSON.parse(JSON.stringify(error)), error);
});
