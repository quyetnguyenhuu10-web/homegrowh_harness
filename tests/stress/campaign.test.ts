import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { HHError } from "@hh/error-contract";
import { runSessionLanes } from "./campaign.ts";

function deferred() {
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
}

test("all session lanes start independently and the barrier waits for every first result", async () => {
    const items = [0, 1, 2];
    const ready = items.map(() => deferred());
    const finished = items.map(() => deferred());
    const started: number[] = [];
    let releases = 0;
    const running = runSessionLanes(items, item => {
        started.push(item);
        return finished[item]!.promise;
    }, item => ready[item]!.promise, () => {
        ++releases;
        for (const lane of finished) lane.resolve();
    }, () => assert.fail("healthy campaign requested stop"));
    assert.deepEqual(started, items);
    ready[0]!.resolve();
    await nextTurn();
    assert.equal(releases, 0);
    for (const item of ready) item.resolve();
    await running;
    assert.equal(releases, 1);
});

test("startup failure stops and joins all lanes while preserving independent native errors", async () => {
    const primary: HHError = { source: "sandbox", operation: "grant_filesystem", type: "system_error",
        message: "Original native failure", data: [{ api: "SetNamedSecurityInfoW", code: 5, path: "first" }], causes: [] };
    const secondary: HHError = { ...primary, data: [{ api: "GetNamedSecurityInfoW", code: 2, path: "second" }] };
    const lanes = [deferred(), deferred()];
    let stopped = false, released = false;
    const running = runSessionLanes([0, 1], item => lanes[item]!.promise,
        item => item === 0 ? Promise.reject(primary) : Promise.resolve(),
        () => { released = true; }, () => {
            stopped = true;
            lanes[0]!.reject(primary);
            lanes[1]!.reject(secondary);
        });
    await assert.rejects(running, (error: unknown) => {
        assert.equal(stopped, true);
        assert.equal(released, true);
        const structured = error as HHError;
        assert.deepEqual(Object.keys(structured).sort(), ["causes", "data", "message", "operation", "source", "type"]);
        assert.equal(structured.causes[0], primary);
        assert.equal(structured.causes[1], secondary);
        assert.deepEqual(structured.data, []);
        return true;
    });
});

test("a repeated native lane failure is normalized once with its original code, path and cause", async () => {
    const lower: HHError = { source: "ipc_client", operation: "receive", type: "system_error",
        message: "Original IPC error", data: [{ code: 109, path: "original-pipe" }], causes: [] };
    const original = Object.assign(new Error("original native message", { cause: lower }), {
        code: "ORIGINAL_CODE", path: "original-path", syscall: "original-syscall",
    });
    await assert.rejects(runSessionLanes([0], () => Promise.reject(original),
        () => Promise.reject(original), () => {}, () => {}), (error: unknown) => {
        const structured = error as HHError;
        assert.equal(structured.message, original.message);
        assert.ok(structured.data.some(data => {
            const native = data as Record<string, unknown>;
            return native.code === original.code && native.path === original.path && native.stack === original.stack;
        }));
        assert.equal(structured.causes.length, 1);
        assert.equal(structured.causes[0], lower);
        return true;
    });
});
