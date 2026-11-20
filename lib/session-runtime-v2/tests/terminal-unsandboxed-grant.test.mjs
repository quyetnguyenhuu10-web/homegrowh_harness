import assert from "node:assert/strict";
import test from "node:test";
import { grantTerminalUnsandboxed } from "../dist/commands.js";
import { invokeSessionRuntime, sessionRuntime } from "../dist/session_api.public.js";

test("TerminalRun grant encodes native opcode 23 and an empty array for direct calls", () => {
    assert.deepEqual(grantTerminalUnsandboxed(7n, 12n, 4n, []), {
        value: [7n, 23, { turn_id: 12n, tool_index: 4n, child_indices: [] }], error: null,
    });
    assert.deepEqual(grantTerminalUnsandboxed(8n, 12n, 4n, [0, 3n]), {
        value: [8n, 23, { turn_id: 12n, tool_index: 4n, child_indices: [0n, 3n] }], error: null,
    });
});

test("TerminalRun grant rejects malformed IDs or child indices before native dispatch", () => {
    const invalid = [
        [0n, 12n, 4n, []], [7n, 0n, 4n, []], [7n, -1n, 4n, []],
        [7n, 12n, -1n, []], [7n, 12n, 4n, undefined],
        [7n, 12n, 4n, [1n, 1]], [7n, 12n, 4n, [-1n]],
        [7n, 12n, 4n, [1.5]], [7n, 12n, 4n, ["1"]],
        [7n, 12n, 4n, Array(65).fill(0n)],
    ];
    for (const input of invalid) {
        const result = grantTerminalUnsandboxed(...input);
        assert.equal(result.value, null);
        assert.equal(result.error?.type, "validation_error");
    }
});

test("named Session API routes a validated grant to the trusted native capability", async () => {
    const original = sessionRuntime.grantTerminalUnsandboxed;
    const calls = [];
    sessionRuntime.grantTerminalUnsandboxed = async (...args) => {
        calls.push(args);
        return { value: { status: "granted" }, error: null };
    };
    try {
        const input = { runtime_id: 1n, command_id: 7n, turn_id: 12n,
            tool_index: 4n, child_indices: [0n, 3n] };
        assert.deepEqual(await invokeSessionRuntime("grant_terminal_unsandboxed", input), {
            value: { status: "granted" }, error: null,
        });
        assert.deepEqual(calls, [[1n, 7n, 12n, 4n, [0n, 3n]]]);
        for (const invalid of [
            { ...input, child_indices: undefined },
            { ...input, command_id: "7" },
            { ...input, tool_index: -1 },
        ]) {
            const result = await invokeSessionRuntime("grant_terminal_unsandboxed", invalid);
            assert.equal(result.error?.type, "validation_error");
        }
        assert.equal(calls.length, 1);
    } finally {
        sessionRuntime.grantTerminalUnsandboxed = original;
    }
});
