import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import { test } from "node:test";
import { type HHError } from "@hh/error-contract";

import { runWithStreams } from "./lifecycle.ts";

function nativeFailure(operation: string): HHError {
    return {
        source: "sandbox", operation, type: "system_error",
        message: "Access is denied.",
        data: [{ api: operation, code: 5, category: "system", path: "C:\\Users" }],
        causes: [],
    };
}

test("early stream rejections are observed and the original tool error survives", async () => {
    const original = nativeFailure("SetFileSecurityW");
    let closed = false;
    const result = await runWithStreams(
        [Promise.reject(original), Promise.reject(original)],
        async () => { await nextTurn(); throw original; },
        async () => { closed = true; return { code: 0, signal: null }; },
    );
    assert.equal(closed, true);
    assert.equal(result.value, null);
    assert.equal(result.error, original);
});

test("cleanup and stream failures retain independent causes", async () => {
    const tool = nativeFailure("SetFileSecurityW");
    const close = nativeFailure("close_runtime");
    const stream = nativeFailure("stream_error");
    const result = await runWithStreams(
        [Promise.reject(stream)],
        async () => { throw tool; },
        async () => { throw close; },
    );
    assert.equal(result.value, null);
    assert.deepEqual(result.error?.causes, [tool, close, stream]);
});

test("runtime closes before waiting for stream EOF", async () => {
    let eof!: () => void;
    const stream = new Promise<void>((resolve) => { eof = resolve; });
    const exit = { code: 0, signal: null };
    const result = await runWithStreams([stream], async () => {}, async () => {
        eof();
        return exit;
    });
    assert.equal(result.value, exit);
    assert.equal(result.error, null);
});
