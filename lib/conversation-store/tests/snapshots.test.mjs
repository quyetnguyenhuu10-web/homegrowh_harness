import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, appendEventsBatch, readAllEvents, readEventPage } from "../dist/store_api.database.support_public.js";
import { messageBodyFromEvents } from "../dist/message_body.js";
let sequence = 0;
const event = (type, data, source = "provider", stream = "s") => ({
  kind: "event", sequence: ++sequence, timestamp_ms: 1, source, level: 2, type,
  references: [{ type: "stream_id", value: stream }], data,
});

test("all four streaming payloads are rejected atomically; other events remain durable", async t => {
  const directory = await mkdtemp(join(tmpdir(), "hh-snapshot-db-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const delta of [{ content: "x" }, { reasoning: "x" }, { reasoning_content: "x" }, { tool_calls: [{ index: 0 }] }]) {
    await assert.rejects(appendEventsBatch(directory, "test.db", [event("usage", { tokens: 1 }),
      event("data", { phase: "request", raw: JSON.stringify({ choices: [{ delta }] }) })]),
    { source: "database", operation: "persist_event", type: "validation_error" });
  }
  assert.deepEqual(await readAllEvents(directory, "test.db"), []);
  for (const type of ["tool_ready", "tool_call", "tool_result", "request_failed", "finished"]) {
    await appendEvent(directory, "test.db", event(type, { marker: type }, "sessions"));
  }
  assert.equal((await readAllEvents(directory, "test.db")).length, 5);
  const first = await readEventPage(directory, "test.db", undefined, 2);
  const older = await readEventPage(directory, "test.db", first.events[0].row_position, 2);
  const newer = await readEventPage(directory, "test.db", undefined, 2, older.events.at(-1).row_position);
  assert.deepEqual(newer.events.map(e => e.row_position), first.events.map(e => e.row_position));
  assert.equal(newer.has_newer, false);
});

test("history replaces cumulative snapshots, ignores deltas and canonical tool_call payloads", () => {
  const events = [event("content_snapshot", { phase: "request", content: "a" }),
    event("content_snapshot", { phase: "request", content: "abc" }),
    event("data", { phase: "request", raw: '{"choices":[{"delta":{"content":"MUST NOT READ"}}]}' }),
    event("tool_snapshot", { turn_id: 1, tool_index: 0, tool_call: { id: "call", function: { arguments: "{" } } }, "sessions"),
    event("tool_snapshot", { turn_id: 1, tool_index: 0, tool_call: { id: "call", function: { arguments: "{}" } } }, "sessions"),
    event("tool_call", { tool_call: { id: "wrong" } }, "sessions"),
    event("tool_result", { result: { role: "tool", tool_call_id: "call", content: "ok" } }, "sessions")];
  const history = messageBodyFromEvents(events).messages;
  assert.equal(history[0].content, "abc");
  assert.deepEqual(history[0].tool_calls, [{ id: "call", function: { arguments: "{}" } }]);
  assert.equal(history[1].tool_call_id, "call");
});

test("only the snapshot belonging to the latest completed compaction sets the history boundary", () => {
  const events = [event("summary_snapshot", { phase: "summary", content: "completed" }, "provider", "first"),
    event("finished", { phase: "summary" }, "provider", "first"),
    event("content_snapshot", { phase: "request", content: "after" }, "provider", "request"),
    event("summary_snapshot", { phase: "summary", content: "incomplete" }, "provider", "second"),
    event("finished", { phase: "summary" }, "provider", "unrelated")];
  assert.deepEqual(messageBodyFromEvents(events).messages,
    [{ role: "user", content: "completed" }, { role: "assistant", content: "after" }]);
});
