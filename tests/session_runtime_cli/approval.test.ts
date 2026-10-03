import assert from "node:assert/strict";
import { test } from "node:test";
import { PassThrough } from "node:stream";
import { setImmediate as nextTurn } from "node:timers/promises";
import { ToolApprovalGate } from "./approval.ts";
import type { HHError } from "@hh/plugin-loader";

test("one typed approval permits only the tool currently waiting", async () => {
    const input = new PassThrough();
    const displayed: unknown[] = [];
    const gate = new ToolApprovalGate(input, false, value => displayed.push(value));
    try {
        assert.equal(gate.ready(7, 0), false);
        input.write("approve\n");
        await nextTurn();
        assert.equal(gate.ready(7, 0), true);
        assert.equal(gate.ready(7, 1), false);
        assert.equal(gate.ready(7, 1), false);
        assert.equal(displayed.length, 2);
        input.write("anything else\n");
        await nextTurn();
        assert.equal(gate.ready(7, 1), false);
        input.write("approve\n");
        await nextTurn();
        assert.equal(gate.ready(7, 1), true);
        assert.equal(gate.ready(8, 0), false);
        input.end();
        await nextTurn();
        assert.throws(() => gate.ready(8, 0), error => {
            const failure = error as HHError;
            return failure.source === "session_runtime_cli" && failure.type === "state_error"
                && (failure.data[0] as { turn_id: number }).turn_id === 8;
        });
    } finally { gate.close(); }
});

test("automatic CLI mode still lets the caller send one permit at a time", () => {
    const input = new PassThrough();
    const gate = new ToolApprovalGate(input, true, () => assert.fail("Automatic mode requested interactive input"));
    assert.equal(gate.ready(7, 0), true);
    assert.equal(gate.ready(7, 1), true);
    gate.close();
    input.destroy();
});

test("approval input failures retain their original native data", () => {
    const input = new PassThrough();
    const gate = new ToolApprovalGate(input, false, () => {});
    try {
        assert.equal(gate.ready(1, 0), false);
        const native = Object.assign(new Error("original input failure"), { code: "EIO", syscall: "read", path: "stdin" });
        input.emit("error", native);
        assert.throws(() => gate.ready(1, 0), error => {
            const failure = error as HHError;
            return failure.message === native.message && failure.data.some(value => {
                const data = value as { code?: string; syscall?: string; path?: string } | null;
                return data?.code === "EIO" && data.syscall === "read" && data.path === "stdin";
            });
        });
    } finally { gate.close(); input.destroy(); }
});
