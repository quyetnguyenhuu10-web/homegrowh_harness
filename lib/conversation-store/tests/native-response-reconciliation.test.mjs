import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createConversationStore, projectHistoryFromRuntimeEvents } from "../dist/index.js";
import { decodeCanonicalForEndpoint } from "../dist/vendor_history.js";

const stream = [{ type: "stream_id", value: "provider-0" }];
function event(sequence, source, type, data, refs = []) {
    return { kind: "event", sequence, timestamp_ms: sequence, source, type,
        level: 2, references: refs, data };
}
const user = (sequence, content) =>
    event(sequence, "host_desktop", "user_message",
        { content, model_id: "codex/gpt-6.1-sol", provider: "openai" });
function complete(sequence, terminal, nativeOutput) {
    return event(sequence, "provider", "data", {
        phase: "request",
        raw: JSON.stringify({ type: "response.completed", response: {
            status: "completed", output: terminal } }),
        ...(nativeOutput === undefined ? {} : { native_output: nativeOutput }),
    }, stream);
}

test("DSL restores native-reconciled output from one durable completion across Sessions", async t => {
    const directory = await mkdtemp(join(tmpdir(), "hh-native-completion-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const location = { directory, file: "conversation.db" };
    const db = createConversationStore();
    const reasoning = { id: "rs_1", type: "reasoning", summary: [], encrypted_content: "secret-opaque" };
    const message = { id: "msg_1", type: "message", role: "assistant", phase: "commentary",
        content: [{ type: "output_text", text: "Working" }] };
    const call = { id: "fc_1", type: "function_call", call_id: "call_1",
        name: "Execute", arguments: "{}" };
    const rows = [
        user(1, "Inspect repository"),
        event(2, "sessions_v2", "request_start", { turn_id: 1 }),
        complete(3, [], [reasoning, message, call]),
        event(4, "sessions_v2", "tool_snapshot", { turn_id: 1, tool_index: 0,
            tool_call: { id: "call_1", type: "function",
                function: { name: "Execute", arguments: "{}" } } }),
        event(5, "sessions_v2", "tool_result", { call_id: "call_1",
            result: { role: "tool", tool_call_id: "call_1", content: "ok" } }),
        user(6, "Next Send"),
    ];
    const expected = [reasoning, message, call];
    const memory = projectHistoryFromRuntimeEvents(rows).messages;
    assert.deepEqual(memory.filter(row => row.response_item).map(row => row.response_item), expected);
    assert.equal(memory.filter(row => Array.isArray(row.tool_calls)).length, 1,
        "The Session tool_snapshot must not create a second call");
    assert.equal(memory.at(-2).tool_call_id, "call_1");
    for (const row of rows)
        assert.equal((await db.invoke("append", { ...location, event: row })).error, null);
    const disk = await db.invoke("read_normalized_history_all", location);
    assert.equal(disk.error, null);
    assert.deepEqual(disk.value.messages, memory);
    const wire = decodeCanonicalForEndpoint(memory, "http://127.0.0.1:20128/v1/responses").input;
    assert.deepEqual(wire.slice(1, 4), expected);
    assert.equal(wire.filter(row => row.type === "function_call").length, 1);
    const sqlite = new DatabaseSync(join(directory, location.file));
    const stored = JSON.parse(sqlite.prepare("SELECT data_json FROM events WHERE sequence=3").get().data_json);
    assert.deepEqual(stored.native_output, expected, "The reconciled snapshot must be durable");
    sqlite.close();
});

test("DSL completion prefers native opaque output but supports old terminal-only rows", async t => {
    const directory = await mkdtemp(join(tmpdir(), "hh-native-partial-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const db = createConversationStore(), location = { directory, file: "conversation.db" };
    const reasoning = { id: "rs_partial", type: "reasoning", summary: [],
        encrypted_content: "only-in-native" };
    const message = { id: "msg_2", type: "message", role: "assistant", phase: "final",
        content: [{ type: "output_text", text: "Answer" }] };
    const rows = [
        user(1, "Question"),
        complete(2, [{ id: reasoning.id, type: "reasoning", summary: [] }, message],
            [reasoning, message]),
        user(3, "Follow up"),
        complete(4, [message]),
    ];
    const expected = [reasoning, message, message];
    assert.deepEqual(projectHistoryFromRuntimeEvents(rows).messages
        .filter(row => row.response_item).map(row => row.response_item), expected);
    for (const row of rows)
        assert.equal((await db.invoke("append", { ...location, event: row })).error, null);
    const saved = await db.invoke("read_normalized_history_all", location);
    assert.equal(saved.error, null);
    assert.deepEqual(saved.value.messages.filter(row => row.response_item)
        .map(row => row.response_item), expected);
});

test("DSL does not replay native output on failed completion", () => {
    const failed = event(2, "provider", "data", { phase: "request",
        native_output: [{ id: "rs_bad", type: "reasoning", encrypted_content: "not-completed" }],
        raw: JSON.stringify({ type: "response.failed", response: { status: "failed" } }) }, stream);
    assert.deepEqual(projectHistoryFromRuntimeEvents([user(1, "Question"), failed]).messages,
        [{ role: "user", content: "Question" }]);
});
