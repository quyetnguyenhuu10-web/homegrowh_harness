import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createConversationStore } from "../dist/index.js";

const event = (n, source, type, at, data, references = []) => ({
  kind: "event", sequence: BigInt(n), timestamp_ms: BigInt(at),
  source, type, level: 2, data, references,
});
const user = (n, at, id, content) => event(n, "client", "user_message", at,
  { ...(id === null ? {} : { input_id: id }), content, model_id: "test", provider: "openai" });
async function ok(store, name, input) {
  const reply = await store.invoke(name, input);
  assert.equal(reply.error, null, name + ": " + (reply.error === null ? "ok" : String(reply.error.message)));
  return reply.value;
}
async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), "hh-legacy-send-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, file: "conversation.db", store: createConversationStore() };
}
async function cache(store, input, rows) {
  const v = await ok(store, "read_display_cache_version", input);
  await ok(store, "replace_display_cache", { ...input, revision: v.source_revision,
    mutation_epoch: v.mutation_epoch, terminal_revision: v.terminal_revision,
    through_position: v.source_revision, tools: [],
    rows: rows.map(row => ({ id: row.id, row })) });
}
function durations(owner, candidates) {
  return candidates.map(proof => {
    const id = "session-duration:" + JSON.stringify([owner, proof.send_id]);
    return { proof, row_id: id, row: {
      id, type: "session_duration", sendId: proof.send_id,
      firstAiRowAtMs: proof.first_ai_at_ms, sendStartedAtMs: proof.send_started_at_ms,
      sessionEndedAtMs: proof.session_ended_at_ms,
    } };
  });
}
function display(id, type, extra = {}) { return { id, type, ...extra }; }

test("legacy untagged Sends yield ordered historical duration, raw JSON copy and persisted rating", async t => {
  const input = await fixture(t), store = input.store, start = 1794800000000;
  await ok(store, "append_batch", { ...input, events: [
    user(1, start, "old-one", "question 1"),
    event(2, "sessions_v2", "tool_snapshot", start + 11000,
      { call_id: "tool-1", arguments: { cmd: "test" } }),
    event(3, "sessions_v2", "tool_result", start + 14000,
      { call_id: "tool-1", result: { stdout: "original JSON", nested: [1, 2] } }),
    event(4, "provider", "content_snapshot", start + 15000,
      { phase: "request", content: "answer 1" }, [{ type: "stream_id", value: "a" }]),
    user(5, start + 40000, null, "question 2"),
    event(6, "provider", "content_snapshot", start + 48000,
      { phase: "request", content: "answer 2" }, [
        { type: "desktop_run_id", value: "db:5" }, { type: "stream_id", value: "b" }]),
    event(7, "provider", "data", start + 50500,
      { phase: "request", raw: JSON.stringify({ type: "response.completed",
        response: { output: [{ type: "message", role: "assistant", content: [] }] } }) },
      [{ type: "desktop_run_id", value: "db:5" }]),
    event(8, "sessions_v2", "session_finished", start + 55000, {},
      [{ type: "desktop_run_id", value: "old-one" }]),
    event(9, "sessions_v2", "session_finished", start + 56000, {},
      [{ type: "desktop_run_id", value: "db:5" }]),
  ] });
  await cache(store, input, [
    display("old-one", "user", { inputId: "old-one", content: "question 1" }),
    display("text-one", "reply", { content: "answer 1" }),
    display("db:5", "user", { inputId: "db:5", content: "question 2" }),
    display("text-two", "reply", { content: "answer 2" }),
  ]);
  const scan = await ok(store, "read_legacy_send_candidates", { ...input, limit: 128 });
  assert.deepEqual(scan.candidates.map(p => p.send_id), ["old-one", "db:5"]);
  assert.deepEqual(scan.candidates.map(p => p.evidence),
    ["native_end", "native_end"]);
  assert.equal(scan.candidates[0].scope_through_position, "4",
    "a late tagged EOF must not claim the newer user's untagged events");
  const entries = durations("legacy-owner", scan.candidates);
  assert.deepEqual(await ok(store, "materialize_legacy_send_history", {
    ...input, source_revision: scan.source_revision, entries,
  }), { sealed: 2, rows_added: 2, rows_updated: 0 });
  assert.deepEqual(await ok(store, "materialize_legacy_send_history", {
    ...input, source_revision: scan.source_revision, entries,
  }), { sealed: 0, rows_added: 0, rows_updated: 0 });
  const reopened = createConversationStore();
  const page = await ok(reopened, "read_display_cache_page", {
    ...input, direction: "latest", limit: 20,
  });
  assert.deepEqual(page.rows.map(item => item.id), [
    "old-one", "text-one", entries[0].row_id, "db:5", "text-two", entries[1].row_id,
  ]);
  assert.equal(page.rows[2].row.sendStartedAtMs, start);
  assert.equal(page.rows[2].row.sessionEndedAtMs, start + 55000);
  const copied = await ok(reopened, "read_send_raw_page", {
    ...input, send_id: "old-one", limit: 32,
  });
  const original = copied.text.trimEnd().split("\n").map(JSON.parse);
  assert.deepEqual(original.map(row => row.type),
    ["user_message", "tool_snapshot", "tool_result", "content_snapshot", "session_finished"]);
  assert.deepEqual(original[2].data.result, { stdout: "original JSON", nested: [1, 2] });
  assert.equal(original.at(-1).references[0].value, "old-one");
  assert.deepEqual((await ok(reopened, "read_send_raw_page", {
    ...input, send_id: "db:5", limit: 32,
  })).text.trimEnd().split("\n").map(line => JSON.parse(line).type),
    ["user_message", "content_snapshot", "data", "session_finished"]);
  await ok(reopened, "set_send_feedback", { ...input, send_id: "db:5", feedback: "dislike" });
  assert.deepEqual(await ok(createConversationStore(), "read_send_state", {
    ...input, send_id: "db:5",
  }), { sealed: true, through_position: "9", feedback: "dislike" });
});

test("native EOF without first AI marker is reconstructable; unclosed live prefix stays locked", async t => {
  const input = await fixture(t), store = input.store, start = 1794900000000;
  await ok(store, "append_batch", { ...input, events: [
    user(1, start, "finished", "single AI row"),
    event(2, "provider", "content_snapshot", start + 13000,
      { phase: "request", content: "answer" }, [{ type: "stream_id", value: "native" }]),
    event(3, "sessions_v2", "session_finished", start + 14000, {}),
    user(4, start + 19000, "active", "still running"),
    event(5, "provider", "content_snapshot", start + 21000,
      { phase: "request", content: "partial content" }, [{ type: "stream_id", value: "active" }]),
  ] });
  await cache(store, input, [
    display("finished", "user", { inputId: "finished", content: "single AI row" }),
    display("answer", "reply", { content: "answer" }),
    display("active", "user", { inputId: "active", content: "still running" }),
    display("partial", "reply", { content: "partial content" }),
  ]);
  const scan = await ok(store, "read_legacy_send_candidates", { ...input, limit: 128 });
  assert.deepEqual(scan.candidates.map(p => p.send_id), ["finished"]);
  assert.equal(scan.candidates[0].session_ended_at_ms - scan.candidates[0].send_started_at_ms, 14000);
  await ok(store, "materialize_legacy_send_history", {
    ...input, source_revision: scan.source_revision, entries: durations("legacy-owner", scan.candidates),
  });
  assert.equal((await ok(store, "read_send_state", { ...input, send_id: "active" })).sealed, false);
  assert.equal((await store.invoke("read_send_raw_page", {
    ...input, send_id: "active", limit: 32,
  })).error?.type, "state_error");
});

test("migration refuses stale revisions and fabricated native completion", async t => {
  const input = await fixture(t), store = input.store;
  await ok(store, "append_batch", { ...input, events: [
    user(1, 1795000000000, "old", "prompt"),
    event(2, "sessions_v2", "session_finished", 1795000005000, {}),
  ] });
  await cache(store, input, [display("old", "user", { inputId: "old", content: "prompt" })]);
  const scan = await ok(store, "read_legacy_send_candidates", { ...input, limit: 128 });
  for (const entry of [null, {}, { proof: null },
    { proof: { send_id: 42 }, row_id: "session-duration:invalid", row: {} }]) {
    const rejected = await store.invoke("materialize_legacy_send_history", {
      ...input, source_revision: scan.source_revision, entries: [entry],
    });
    assert.equal(rejected.error?.type, "validation_error");
    assert.equal((await ok(store, "read_send_state", { ...input, send_id: "old" })).sealed, false);
  }
  const forged = durations("owner", scan.candidates);
  forged[0].proof.session_ended_at_ms += 50000;
  assert.equal((await store.invoke("materialize_legacy_send_history", {
    ...input, source_revision: scan.source_revision, entries: forged,
  })).error?.type, "state_error");
  await ok(store, "append", { ...input, event: event(3, "provider", "data",
    1795000006000, { raw: "[DONE]" }) });
  assert.equal((await store.invoke("materialize_legacy_send_history", {
    ...input, source_revision: scan.source_revision, entries: durations("owner", scan.candidates),
  })).error?.type, "state_error");
  assert.equal((await ok(store, "read_send_state", { ...input, send_id: "old" })).sealed, false);
});

test("a model completed response followed by a tool continuation never seals an unfinished Send", async t => {
  const input = await fixture(t), store = input.store, start = 1795400000000;
  await ok(store, "append_batch", { ...input, events: [
    user(1, start, "in-flight", "call tools"),
    event(2, "provider", "data", start + 500,
      { raw: JSON.stringify({ type: "response.completed", response: {
        output: [{ type: "message", role: "assistant", content: [] }],
      } }) }),
    event(3, "sessions_v2", "tool_result", start + 1000,
      { call_id: "tool-pending", result: { success: true } }),
  ] });
  await cache(store, input, [
    display("in-flight", "user", { inputId: "in-flight", content: "call tools" }),
  ]);
  const scan = await ok(store, "read_legacy_send_candidates", { ...input, limit: 128 });
  assert.deepEqual(scan.candidates, []);
  assert.equal((await ok(store, "read_send_state", { ...input, send_id: "in-flight" })).sealed, false);
});

test("a newer user and final provider response NEVER close a prior running Send", async t => {
  const input = await fixture(t), store = input.store, start = 1795500000000;
  await ok(store, "append_batch", { ...input, events: [
    user(1, start, "A", "older running request"),
    event(2, "provider", "content_snapshot", start + 900,
      { phase: "request", content: "partial A" }, [{ type: "stream_id", value: "a" }]),
    user(3, start + 1300, "B", "queued request"),
    event(4, "provider", "content_snapshot", start + 2000,
      { phase: "request", content: "partial B" }, [
        { type: "desktop_run_id", value: "B" }, { type: "stream_id", value: "b" }]),
    event(5, "provider", "data", start + 2300,
      { phase: "request", raw: JSON.stringify({ type: "response.completed", response: {
        output: [{ type: "message", role: "assistant", content: [] }],
      } }) }, [{ type: "desktop_run_id", value: "B" }]),
    event(6, "sessions_v2", "tool_result", start + 2600,
      { call_id: "A-pending", result: { success: true } },
      [{ type: "desktop_run_id", value: "A" }]),
  ] });
  await cache(store, input, [
    display("A", "user", { inputId: "A", content: "older running request" }),
    display("A-text", "reply", { content: "partial A" }),
    display("B", "user", { inputId: "B", content: "queued request" }),
    display("B-text", "reply", { content: "partial B" }),
  ]);
  const scan = await ok(store, "read_legacy_send_candidates", { ...input, limit: 128 });
  assert.deepEqual(scan.candidates, []);
  for (const send_id of ["A", "B"]) {
    assert.equal((await ok(store, "read_send_state", { ...input, send_id })).sealed, false);
    assert.equal((await store.invoke("read_send_raw_page", {
      ...input, send_id, limit: 16,
    })).error?.type, "state_error");
    assert.equal((await store.invoke("set_send_feedback", {
      ...input, send_id, feedback: "like",
    })).error?.type, "state_error");
  }
});

test("late tagged native EOF closes the RIGHT Send without copying intervening user's events", async t => {
  const input = await fixture(t), store = input.store, start = 1795600000000;
  const tagged = id => [{ type: "desktop_run_id", value: id }];
  const first = [
    user(1, start, "A", "question A"),
    event(2, "provider", "content_snapshot", start + 4000,
      { phase: "request", content: "A's original reply" }, [
        ...tagged("A"), { type: "stream_id", value: "a" }]),
    user(3, start + 6000, "B", "question B"),
    event(4, "provider", "content_snapshot", start + 6500,
      { phase: "request", content: "B's original reply" }, [
        ...tagged("B"), { type: "stream_id", value: "b" }]),
  ];
  const rows = [
    display("A", "user", { inputId: "A", content: "question A" }),
    display("A-text", "reply", { content: "A's original reply" }),
    display("B", "user", { inputId: "B", content: "question B" }),
    display("B-text", "reply", { content: "B's original reply" }),
  ];
  await ok(store, "append_batch", { ...input, events: first });
  await cache(store, input, rows);
  assert.deepEqual((await ok(store, "read_legacy_send_candidates", {
    ...input, limit: 64,
  })).candidates, []);
  await ok(store, "append", { ...input, event: event(5, "sessions_v2",
    "session_finished", start + 16000, {}, tagged("A")) });
  await cache(store, input, rows);
  const afterA = await ok(store, "read_legacy_send_candidates", { ...input, limit: 64 });
  assert.deepEqual(afterA.candidates.map(item => item.send_id), ["A"]);
  assert.equal(afterA.candidates[0].next_user_id, "B");
  assert.equal(afterA.candidates[0].through_position, "5");
  assert.equal(afterA.candidates[0].scope_through_position, "1",
    "a tagged provider row is independently matched; the untagged scope must not expand");
  await ok(store, "materialize_legacy_send_history", {
    ...input, source_revision: afterA.source_revision, entries: durations("owner", afterA.candidates),
  });
  assert.equal((await ok(store, "read_send_state", { ...input, send_id: "A" })).sealed, true);
  assert.equal((await ok(store, "read_send_state", { ...input, send_id: "B" })).sealed, false);
  const copyA = await ok(store, "read_send_raw_page", { ...input, send_id: "A", limit: 64 });
  assert.deepEqual(copyA.text.trim().split("\n").map(line => JSON.parse(line).type),
    ["user_message", "content_snapshot", "session_finished"]);
  assert.ok(!copyA.text.includes("question B"));
  assert.ok(!copyA.text.includes("B's original reply"));
  await ok(store, "append", { ...input, event: event(6, "sessions_v2",
    "session_finished", start + 18000, {}, tagged("B")) });
  await cache(store, input, [...rows, ...durations("owner", afterA.candidates).map(entry => entry.row)]);
  const both = await ok(store, "read_legacy_send_candidates", { ...input, limit: 64 });
  assert.deepEqual(both.candidates.map(item => item.send_id), ["A", "B"]);
  await ok(store, "materialize_legacy_send_history", {
    ...input, source_revision: both.source_revision, entries: durations("owner", both.candidates),
  });
  assert.equal((await ok(store, "read_send_state", { ...input, send_id: "B" })).sealed, true);
  const copyB = await ok(store, "read_send_raw_page", { ...input, send_id: "B", limit: 64 });
  assert.deepEqual(copyB.text.trim().split("\n").map(line => JSON.parse(line).type),
    ["user_message", "content_snapshot", "session_finished"]);
  assert.ok(!copyB.text.includes("question A"));
});

test("ambiguous untagged native EOF after overlapping user rows is NOT attributed to either Send", async t => {
  const input = await fixture(t), store = input.store, start = 1795700000000;
  await ok(store, "append_batch", { ...input, events: [
    user(1, start, "A", "question A"),
    user(2, start + 1000, "B", "question B"),
    event(3, "sessions_v2", "session_finished", start + 2000, {}),
  ] });
  await cache(store, input, [
    display("A", "user", { inputId: "A", content: "question A" }),
    display("B", "user", { inputId: "B", content: "question B" }),
  ]);
  assert.deepEqual((await ok(store, "read_legacy_send_candidates", {
    ...input, limit: 64,
  })).candidates, []);
});

test("pre-upgrade false legacy receipt cannot unlock and is removed on explicit DB repair", async t => {
  const input = await fixture(t), store = input.store, start = 1795800000000;
  await ok(store, "append_batch", { ...input, events: [
    user(1, start, "A", "still running"),
    event(2, "provider", "content_snapshot", start + 600,
      { phase: "request", content: "prefix" }, [{ type: "stream_id", value: "a" }]),
    user(3, start + 1000, "B", "queued"),
  ] });
  const staleId = "session-duration:" + JSON.stringify(["owner", "A"]);
  await cache(store, input, [
    display("A", "user", { inputId: "A", content: "still running" }),
    display("A-text", "reply", { content: "prefix" }),
    display("B", "user", { inputId: "B", content: "queued" }),
    display(staleId, "session_duration", {
      sendId: "A", firstAiRowAtMs: start + 600, sessionEndedAtMs: start + 600,
    }),
  ]);
  const db = new DatabaseSync(join(input.directory, input.file));
  try {
    db.prepare("INSERT INTO legacy_send_scopes(send_id,user_position,through_position,source_revision) VALUES (?,?,?,?)")
      .run("A", 1, 2, 3);
    db.prepare("INSERT INTO send_finalization_receipts(send_id,through_position,event_count,sealed_at_ms) VALUES (?,?,?,?)")
      .run("A", 2, 2, Date.now());
  } finally { db.close(); }
  assert.equal((await ok(store, "read_send_state", { ...input, send_id: "A" })).sealed, false);
  assert.equal((await ok(store, "read_send_states", {
    ...input, send_ids: ["A", "B"],
  })).A.sealed, false);
  assert.equal((await store.invoke("read_send_raw_page", {
    ...input, send_id: "A", limit: 32,
  })).error?.type, "state_error");
  assert.equal((await store.invoke("set_send_feedback", {
    ...input, send_id: "A", feedback: "like",
  })).error?.type, "state_error");
  const version = await ok(store, "read_display_cache_version", input);
  assert.deepEqual(await ok(store, "materialize_legacy_send_history", {
    ...input, source_revision: version.source_revision, entries: [],
  }), { sealed: 0, rows_added: 0, rows_updated: 0 });
  const page = await ok(store, "read_display_cache_page", {
    ...input, direction: "latest", limit: 20,
  });
  assert.equal(page.rows.some(entry => entry.id === staleId), false);
  const verifyDb = new DatabaseSync(join(input.directory, input.file));
  try {
    assert.equal(verifyDb.prepare("SELECT 1 FROM send_finalization_receipts WHERE send_id=?").get("A"), undefined);
    assert.equal(verifyDb.prepare("SELECT 1 FROM legacy_send_scopes WHERE send_id=?").get("A"), undefined);
  } finally { verifyDb.close(); }
});

test("two interleaved loop IDs restore independent latest-row endpoints without any native EOF", async t => {
  const input = await fixture(t), store = input.store, start = 1795900000000;
  const refLoop = id => [{ type: "loop_id", value: id }];
  await ok(store, "append_batch", { ...input, events: [
    user(1, start, "A", "first loop question"),
    event(2, "provider", "content_snapshot", start + 10000,
      { phase: "request", content: "loop A answer" }, [
        ...refLoop("loop-A"), { type: "stream_id", value: "a" }]),
    user(3, start + 12000, "B", "second loop question"),
    event(4, "sessions_v2", "user_message_applied", start + 14000,
      { input_id: "B", loop_id: "loop-B" }),
    event(5, "provider", "content_snapshot", start + 15000,
      { phase: "request", content: "loop B answer" }, [
        ...refLoop("loop-B"), { type: "stream_id", value: "b" }]),
    event(6, "sessions_v2", "request_retry_finished", start + 16000,
      { loop_id: "loop-A", attempt: 2 }),
    event(7, "provider", "reasoning_snapshot", start + 17000,
      { phase: "request", reasoning: "later A output" }, [
        ...refLoop("loop-A"), { type: "stream_id", value: "a" }]),
    event(8, "sessions_v2", "request_retry_finished", start + 19000,
      { loop_id: "loop-B", attempt: 2 }),
  ] });
  await cache(store, input, [
    display("A", "user", { inputId: "A", content: "first loop question" }),
    display("A-text", "reply", { content: "loop A answer" }),
    display("B", "user", { inputId: "B", content: "second loop question" }),
    display("B-text", "reply", { content: "loop B answer" }),
  ]);
  const scan = await ok(store, "read_legacy_send_candidates", { ...input, limit: 64 });
  assert.deepEqual(scan.candidates.map(p => p.send_id), ["A", "B"]);
  assert.deepEqual(scan.candidates.map(p => p.evidence), ["loop_boundary", "loop_tail"]);
  assert.deepEqual(scan.candidates.map(p => p.loop_ids), [["loop-A"], ["loop-B"]]);
  assert.deepEqual(scan.candidates.map(p => p.loop_last_position), ["7", "8"]);
  assert.deepEqual(scan.candidates.map(p => p.session_ended_at_ms),
    [start + 17000, start + 19000]);
  assert.equal((await ok(store, "read_send_state", { ...input, send_id: "A" })).sealed, false);
  await ok(store, "materialize_legacy_send_history", {
    ...input, source_revision: scan.source_revision, entries: durations("owner", scan.candidates),
  });
  const reopened = createConversationStore();
  const states = await ok(reopened, "read_send_states", { ...input, send_ids: ["A", "B"] });
  assert.equal(states.A.sealed, true);
  assert.equal(states.B.sealed, true);
  const page = await ok(reopened, "read_display_cache_page", {
    ...input, direction: "latest", limit: 30,
  });
  const durationsOnPage = page.rows.filter(entry => entry.row.type === "session_duration");
  assert.deepEqual(durationsOnPage.map(entry => entry.row.sessionEndedAtMs),
    [start + 17000, start + 19000]);
  const copyA = await ok(reopened, "read_send_raw_page", { ...input, send_id: "A", limit: 32 });
  const copyB = await ok(reopened, "read_send_raw_page", { ...input, send_id: "B", limit: 32 });
  assert.deepEqual(copyA.text.trim().split("\n").map(line => JSON.parse(line).row_position),
    ["1", "2", "6", "7"]);
  assert.deepEqual(copyB.text.trim().split("\n").map(line => JSON.parse(line).row_position),
    ["3", "4", "5", "8"]);
  assert.equal(copyA.text.includes("second loop question"), false);
  assert.equal(copyB.text.includes("first loop question"), false);
});

test("an intervening user bubble in the SAME loop is never a second Send boundary", async t => {
  const input = await fixture(t), store = input.store, start = 1796100000000;
  const parent = [{ type: "desktop_run_id", value: "parent" }];
  const loop = [{ type: "loop_id", value: "loop-parent" }, ...parent];
  const misplacedClock = "session-duration:" + JSON.stringify(["owner", "parent"]);
  await ok(store, "append_batch", { ...input, events: [
    user(1, start, "parent", "start of one native loop"),
    event(2, "provider", "content_snapshot", start + 1500,
      { phase: "request", content: "partial before intervention" },
      [{ type: "stream_id", value: "a" }, ...loop]),
    event(3, "host_desktop", "user_message", start + 2500,
      { input_id: "intervening-user", content: "still inside the same loop",
        model_id: "test", provider: "openai", native_turn_id: "2" },
      [...parent, { type: "input_id", value: "intervening-user" }]),
    event(4, "sessions_v2", "user_message_applied", start + 3000,
      { input_id: "intervening-user", loop_id: "loop-parent" }, parent),
    event(5, "provider", "content_snapshot", start + 12000,
      { phase: "request", content: "final after intervention" },
      [{ type: "stream_id", value: "b" }, ...loop]),
  ] });
  await cache(store, input, [
    display("parent", "user", { inputId: "parent", content: "start of one native loop" }),
    display("before", "reply", { content: "partial before intervention", sendId: "parent" }),
    // Old migrated cache incorrectly inserted the finished clock *before*
    // an intervening user, while hundreds of later native tool rows could
    // push it outside the last 240 rows of the visible transcript.
    display(misplacedClock, "session_duration", { sendId: "parent",
      sendStartedAtMs: start, firstAiRowAtMs: start + 1500,
      sessionEndedAtMs: start + 12000, finalized: false }),
    display("intervening-user", "user", { inputId: "intervening-user",
      content: "still inside the same loop", sendId: "parent" }),
    display("after", "reply", { content: "final after intervention", sendId: "parent" }),
  ]);
  const scan = await ok(store, "read_legacy_send_candidates", { ...input, limit: 128 });
  assert.deepEqual(scan.candidates.map(p => p.send_id), ["parent"],
    "a new user row WITHIN a loop is not a second Session");
  const proof = scan.candidates[0];
  assert.equal(proof.next_user_id, null);
  assert.deepEqual(proof.loop_ids, ["loop-parent"]);
  assert.equal(proof.session_ended_at_ms, start + 12000);
  assert.equal((await ok(store, "read_send_state", { ...input, send_id: "parent" })).sealed, false,
    "a persisted live prefix is not automatically sealed");
  const entries = durations("owner", scan.candidates);
  assert.deepEqual(await ok(store, "materialize_legacy_send_history", {
    ...input, source_revision: scan.source_revision, entries,
  }), { sealed: 1, rows_added: 0, rows_updated: 1 });
  const page = await ok(createConversationStore(), "read_display_cache_page", {
    ...input, direction: "latest", limit: 20,
  });
  assert.deepEqual(page.rows.map(row => row.id), [
    "parent", "before", "intervening-user", "after", entries[0].row_id,
  ]);
  // The repair is idempotent and cannot shuffle stable render-buffer anchors
  // on every reopen.
  assert.deepEqual(await ok(store, "materialize_legacy_send_history", {
    ...input, source_revision: scan.source_revision, entries,
  }), { sealed: 0, rows_added: 0, rows_updated: 0 });
  const copy = await ok(store, "read_send_raw_page", {
    ...input, send_id: "parent", limit: 16,
  });
  assert.deepEqual(copy.text.trimEnd().split("\n").map(row => JSON.parse(row).row_position),
    ["1", "2", "3", "4", "5"]);
  assert.equal((await ok(store, "read_send_state", {
    ...input, send_id: "intervening-user",
  })).sealed, false);
});
