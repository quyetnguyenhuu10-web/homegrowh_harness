import assert from "node:assert/strict";
import { test } from "node:test";
import { terminalError } from "../src/error.ts";

test("existing six-field errors retain identity and nested native causes", () => {
  const original = { source: "native", operation: "spawn", type: "system_error",
    message: "denied", data: [{ code: 5 }], causes: [] };
  assert.equal(terminalError("open", original), original);
  const malformed = { ...original, causes: [{ message: "not a six-field error" }] };
  assert.notEqual(terminalError("open", malformed), malformed);
});

test("normalization retains original native metadata and independent startup/cleanup failures", () => {
  const startup = Object.assign(Error("Invalid private native ABI"), { code: "EABI", api: "spawn" });
  const cleanup = Object.assign(Error("Cannot close native PTY"), { code: "EACCES", syscall: "close", path: "pipe" });
  const result = terminalError("open", new AggregateError([cleanup], "Startup and cleanup failed", { cause: startup }));
  assert.deepEqual(Object.keys(result).sort(), ["causes", "data", "message", "operation", "source", "type"]);
  assert.equal(result.type, "aggregate_error");
  assert.equal(result.causes.length, 2);
  assert.equal(result.causes[0].message, startup.message);
  assert.equal(result.causes[1].message, cleanup.message);
  assert.equal(result.causes[0].data[0].code, "EABI");
  assert.equal(result.causes[1].data[0].syscall, "close");
  assert.doesNotThrow(() => JSON.stringify(result));
});

test("native causal cycles terminate while preserving the causal error", () => {
  const cause = Error("root"); cause.cause = cause;
  const normalized = terminalError("close", cause);
  assert.equal(normalized.message, "root");
  assert.equal(normalized.causes[0].type, "cyclic_error");
  assert.doesNotThrow(() => JSON.stringify(normalized));
});
