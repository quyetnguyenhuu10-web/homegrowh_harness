import assert from "node:assert/strict";
import test from "node:test";
import { enqueueUserMessage } from "../dist/commands.js";
import { invokeSessionRuntime } from "../dist/session_api.public.js";

test("Session V2 enqueue_user_message uses native opcode 18 without a Send/cancel command", () => {
    const valid = enqueueUserMessage(23n, "draft-id", "Hãy bổ sung bước kiểm thử");
    assert.equal(valid.error, null);
    assert.deepEqual(valid.value, [23n, 18, { input_id: "draft-id", content: "Hãy bổ sung bước kiểm thử" }]);
    for (const [id, input, content] of [
        [0n, "id", "text"], [2n, "", "text"], [3n, "id", ""],
        [4n, "id\0suffix", "text"], [5n, "id", "x".repeat(65_537)],
    ]) {
        const rejected = enqueueUserMessage(id, input, content);
        assert.equal(rejected.value, null);
        assert.equal(rejected.error.type, "validation_error");
        assert.equal(rejected.error.operation, "enqueue_user_message");
    }
});

test("Named Session adapter checks input before native dispatch", async () => {
    const invalid = await invokeSessionRuntime("enqueue_user_message", {
        runtime_id: 1n, command_id: 2n, input_id: "id",
    });
    assert.equal(invalid.value, null);
    assert.equal(invalid.error.type, "validation_error");
    assert.match(invalid.error.message, /content/);
});
