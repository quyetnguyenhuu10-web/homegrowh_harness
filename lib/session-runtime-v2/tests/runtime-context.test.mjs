import test from "node:test";
import assert from "node:assert/strict";
import { runtimeTerminals, setRuntimeContext } from "../dist/commands.js";

test("runtime context commands preserve additive native wire shapes and support explicit clear", () => {
  assert.deepEqual(runtimeTerminals(7n), { value: [7n, 16], error: null });
  for (const context of ["", '<runtime_state>{"todos":[]}</runtime_state>']) {
    assert.deepEqual(setRuntimeContext(8n, context), {
      value: [8n, 15, { runtime_context: context }], error: null,
    });
  }
});

test("runtime context commands reject invalid IDs/types before native IPC", () => {
  for (const reply of [runtimeTerminals(0n), setRuntimeContext(0n, ""),
    setRuntimeContext(1n, null), setRuntimeContext(1n, {}), runtimeTerminals(-1)]) {
    assert.equal(reply.value, null);
    assert.equal(reply.error.type, "validation_error");
    assert.deepEqual(Object.keys(reply.error).sort(), ["causes", "data", "message", "operation", "source", "type"]);
  }
});
