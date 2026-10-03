import assert from "node:assert/strict";
import { test } from "node:test";
import type { HHError } from "@hh/plugin-loader";
import { RuntimeReadiness } from "./readiness.ts";

const original: HHError = { source: "sandbox", operation: "registry", type: "system_error",
    message: "Original native failure", data: [{ code: 5, path: "first-workspace" }], causes: [] };

test("registration notifications are queued before command #1 returns and preserve actual ready order", async () => {
    const readiness = new RuntimeReadiness(2);
    readiness.event({ source: "session_runtime", type: "workspace_registration_failed",
        data: { path: "unrelated", filesystem_access: "read_only", error: original } });
    readiness.event({ source: "session_runtime", type: "session_ready", data: { session_id: 1n, state: "request" } });
    readiness.event({ source: "session_runtime", type: "session_ready", data: { session_id: 0, state: "request" } });
    assert.deepEqual(await readiness.next(), { session_id: 1n, state: "request", error: null });
    assert.deepEqual(await readiness.next(), { session_id: 0, state: "request", error: null });
    readiness.close();
});

test("a workspace registration failure stays with its session and keeps the original Error object", async () => {
    const readiness = new RuntimeReadiness(2);
    const waiting = readiness.next();
    readiness.event({ source: "session_runtime", type: "session_registration_failed", data: { session_id: 0, error: original } });
    const failed = await waiting;
    assert.equal(failed.session_id, 0);
    assert.equal(failed.error, original);
    readiness.event({ source: "session_runtime", type: "session_ready", data: { session_id: 1, state: "request" } });
    assert.equal((await readiness.next()).session_id, 1);
});

test("runtime stream failure rejects the registration waiter with the same structured error", async () => {
    const readiness = new RuntimeReadiness(1);
    const rejected = assert.rejects(readiness.next(), error => error === original);
    readiness.fail(original);
    await rejected;
});

test("early EOF identifies registrations that have no outcome", async () => {
    const readiness = new RuntimeReadiness(2);
    readiness.event({ source: "session_runtime", type: "session_ready", data: { session_id: 1, state: "request" } });
    await readiness.next();
    const rejected = assert.rejects(readiness.next(), error => {
        assert.deepEqual((error as HHError).data, [{ pending_session_ids: [0] }]);
        return true;
    });
    readiness.close();
    await rejected;
});

test("duplicate and out-of-range session registration notifications are protocol errors", () => {
    const readiness = new RuntimeReadiness(1);
    const ready = { source: "session_runtime", type: "session_ready", data: { session_id: 0, state: "request" } };
    readiness.event(ready);
    for (const event of [ready, { ...ready, data: { session_id: 1, state: "request" } }]) {
        assert.throws(() => readiness.event(event), error => (error as HHError).type === "protocol_error");
    }
});
