import test from "node:test";
import assert from "node:assert/strict";
import { grantSandboxWrite } from "../dist/commands.js";

test("native workspace grant command carries only path, never tool identity", () => {
  const outcome = grantSandboxWrite(17n, "D:\\OtherWorkspace");
  assert.equal(outcome.error, null);
  assert.deepEqual(outcome.value, [17n, 14, { path: "D:\\OtherWorkspace" }]);
  assert.equal(Object.keys(outcome.value[2]).length, 1);
});

test("invalid workspace grant path is rejected before native IPC", () => {
  for (const [id, path] of [[0n, "D:\\OtherWorkspace"], [1n, ""], [1n, "  "],
    [1n, "D:\\bad\0path"]]) {
    const outcome = grantSandboxWrite(id, path);
    assert.equal(outcome.value, null);
    assert.equal(outcome.error.type, "validation_error");
  }
});
