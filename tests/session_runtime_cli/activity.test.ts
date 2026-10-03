import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { RuntimeActivity } from "./activity.ts";
import type { HHError } from "@hh/plugin-loader";

test("each session wakes only for notifications with its own session_id reference", () => {
    const first = new RuntimeActivity(0);
    const second = new RuntimeActivity(1n);
    const event = { source: "sessions", type: "tool_ready", references: [{ type: "session_id", value: "1" }] };
    first.event(event);
    second.event(event);
    assert.equal(first.version, 0);
    assert.equal(second.version, 1);
    first.event({ ...event, references: [{ type: "session_id", value: "0" }] });
    assert.equal(first.version, 1);
    second.event({ source: "sessions", type: "request_finished" });
    assert.equal(second.version, 1);
});

test("a notification received during snapshot reading is not lost", async () => {
    const activity = new RuntimeActivity();
    const observed = activity.version;
    activity.event({ source: "sessions", type: "tool_ready" });
    await activity.wait(observed);
    assert.equal(activity.version, observed + 1);
});

test("command completions do not trigger a status feedback loop", async () => {
    const activity = new RuntimeActivity();
    let woke = false;
    const waiting = activity.wait(activity.version).then(() => { woke = true; });
    activity.event({ source: "session_runtime", type: "command_finished" });
    activity.event({ source: "provider", type: "data" });
    await nextTurn();
    assert.equal(woke, false);
    assert.equal(activity.version, 0);
    activity.event({ source: "sessions", type: "request_finished" });
    await waiting;
    assert.equal(woke, true);
});

test("request failure notifies a caller waiting on IPC events", async () => {
    const activity = new RuntimeActivity();
    const waiting = activity.wait(activity.version);
    activity.event({ source: "sessions", type: "request_failed" });
    await waiting;
});

test("stream errors wake all waiters and preserve the original error tree", async () => {
    const activity = new RuntimeActivity();
    const original = { source: "ipc_client", operation: "receive", type: "system_error",
        message: "original transport failure", data: [{ code: "EPIPE", syscall: "read", path: "pipe" }],
        causes: [{ source: "native", operation: "read", type: "system_error", message: "broken pipe",
            data: [{ code: 109, category: "system" }], causes: [] }] };
    const first = assert.rejects(activity.wait(activity.version), error => error === original);
    const second = assert.rejects(activity.wait(activity.version), error => error === original);
    activity.fail(original);
    await Promise.all([first, second]);
    await assert.rejects(activity.wait(activity.version), error => error === original);
});

test("EOF wakes a waiting caller instead of leaving it suspended", async () => {
    const activity = new RuntimeActivity();
    const rejected = assert.rejects(activity.wait(activity.version), error =>
        (error as HHError).source === "session_runtime_cli" && (error as HHError).operation === "wait_runtime"
        && (error as HHError).type === "state_error");
    activity.close();
    await rejected;
});
