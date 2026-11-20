import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { appendEvent, readMessageBody, readNormalizedHistoryAll } from "../dist/store_api.database.support_public.js";
import { projectHistoryFromRuntimeEvents } from "../dist/store_api.history.support_public.js";

function event(sequence, source, type, data, stream = null, loop = null) {
    const references = [
        ...(stream === null ? [] : [{ type: "stream_id", value: stream }]),
        ...(loop === null ? [] : [{ type: "loop_id", value: loop }]),
    ];
    return { kind: "event", sequence, timestamp_ms: sequence, source, type,
        level: 2, references, data };
}

const loop = "native-loop-one";
const user = (sequence, content) => event(sequence, "host_desktop", "user_message",
    { content, model_id: "test-model", provider: "openai" });
const start = (sequence, turn, session = loop) =>
    event(sequence, "sessions_v2", "request_start", { turn_id: turn, loop_id: session });
const summary = (sequence, content, session = loop, stream = "compact-1") =>
    event(sequence, "provider", "summary_snapshot", {
        phase: "summary", response: "summary", content,
    }, stream, session);
const summaryFinished = (sequence, session = loop, stream = "compact-1") =>
    event(sequence, "provider", "finished", { phase: "summary" }, stream, session);
const checkpoint = (sequence, messages, session = loop, stream = "compact-1") =>
    event(sequence, "sessions_v2", "compaction_session_current", {
        version: 1, phase: "compaction", special: true, loop_id: session, messages,
    }, stream, session);
const output = (sequence, items, stream, session = loop) =>
    event(sequence, "provider", "data", {
        phase: "request",
        raw: JSON.stringify({ type: "response.completed",
            response: { status: "completed", output: items } }),
    }, stream, session);

function opaqueReasoning(index) {
    const response_item = { type: "reasoning", id: `rs_${index}`,
        summary: [], encrypted_content: `opaque_${index}` };
    return { role: "assistant", response_item };
}

const callItem = { type: "function_call", id: "fc_1", call_id: "call_1",
    name: "Execute", arguments: "{}" };
const current = [
    ...Array.from({ length: 7 }, (_, index) => opaqueReasoning(index)),
    { role: "assistant", response_item: callItem, tool_calls: [
        { id: "call_1", type: "function", function: { name: "Execute", arguments: "{}" } },
    ] },
    { role: "tool", tool_call_id: "call_1", content: "tool output" },
];
const after = { type: "message", id: "msg_after", role: "assistant",
    content: [{ type: "output_text", text: "done" }] };
const afterMessage = { role: "assistant", response_item: after, content: "done" };

async function fixture(t) {
    const directory = await mkdtemp(join(tmpdir(), "hh-compaction-checkpoint-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    return { directory, file: "conversation.db" };
}

test("durable compaction restores exact native session_current after summary without pre-summary replay", async t => {
    const location = await fixture(t);
    const rows = [
        user(1, "old user"),
        start(2, 1),
        output(3, [{ type: "message", role: "assistant",
            content: [{ type: "output_text", text: "already summarized" }] }], "old"),
        start(4, 2),
        output(5, current.slice(0, 8).map(row => row.response_item), "before"),
        event(6, "sessions_v2", "tool_result", {
            result: current[8],
        }),
        start(7, 3),
        summary(8, "compact summary"),
        summaryFinished(9),
        checkpoint(10, current),
        output(11, [after], "compact-1"),
        user(12, "new user"),
    ];
    const expected = [
        { role: "user", content: "compact summary" },
        ...current, afterMessage,
    ];
    assert.deepEqual(projectHistoryFromRuntimeEvents(rows).messages,
        [...expected, { role: "user", content: "new user" }]);
    for (const row of rows) await appendEvent(location.directory, location.file, row);
    assert.deepEqual((await readNormalizedHistoryAll(location.directory, location.file)).messages,
        [...expected, { role: "user", content: "new user" }]);
    assert.deepEqual((await readMessageBody(location.directory, location.file)).messages, expected);
    assert.equal(expected.filter(row => row.response_item?.type === "function_call").length, 1);
    assert.equal(expected.filter(row => row.role === "tool").length, 1);
});

test("empty explicit session_current survives restart and supersedes prior tool events", async t => {
    const location = await fixture(t);
    const rows = [
        user(1, "old"),
        start(2, 1),
        output(3, [callItem], "old"),
        event(4, "sessions_v2", "tool_result", { result: current[8] }),
        start(5, 2),
        summary(6, "summary with no current"),
        summaryFinished(7),
        checkpoint(8, []),
        output(9, [after], "compact-1"),
        user(10, "new"),
    ];
    const expected = [{ role: "user", content: "summary with no current" }, afterMessage];
    assert.deepEqual(projectHistoryFromRuntimeEvents(rows).messages,
        [...expected, { role: "user", content: "new" }]);
    for (const row of rows) await appendEvent(location.directory, location.file, row);
    assert.deepEqual((await readMessageBody(location.directory, location.file)).messages, expected);
});

test("matching duplicate checkpoint is idempotent; foreign loop snapshot cannot overwrite current", () => {
    const rows = [
        user(1, "old"),
        summary(2, "summary"),
        summaryFinished(3),
        checkpoint(4, current),
        checkpoint(5, current),
        checkpoint(6, [{ role: "assistant", content: "foreign" }], "other-loop"),
        output(7, [after], "compact-1"),
    ];
    assert.deepEqual(projectHistoryFromRuntimeEvents(rows).messages,
        [{ role: "user", content: "summary" }, ...current, afterMessage]);
});

test("no checkpoint or a mismatched loop never infers old current from tool events", () => {
    const base = [
        user(1, "old"),
        start(2, 1),
        output(3, [callItem], "old"),
        event(4, "sessions_v2", "tool_result", { result: current[8] }),
        start(5, 2),
        summary(6, "summary"),
        summaryFinished(7),
    ];
    const expected = [{ role: "user", content: "summary" }, afterMessage];
    assert.deepEqual(projectHistoryFromRuntimeEvents([
        ...base, output(8, [after], "compact-1"),
    ]).messages, expected);
    assert.deepEqual(projectHistoryFromRuntimeEvents([
        ...base, checkpoint(8, current, "other-loop"),
        output(9, [after], "compact-1"),
    ]).messages, expected);
});

test("latest completed compaction owns its own checkpoint, without earlier snapshot duplication", () => {
    const latest = [
        summary(1, "first", loop, "compact-1"),
        summaryFinished(2, loop, "compact-1"),
        checkpoint(3, current, loop, "compact-1"),
        output(4, [after], "compact-1"),
        summary(5, "second", loop, "compact-2"),
        summaryFinished(6, loop, "compact-2"),
        checkpoint(7, [], loop, "compact-2"),
        output(8, [after], "compact-2"),
    ];
    assert.deepEqual(projectHistoryFromRuntimeEvents(latest).messages,
        [{ role: "user", content: "second" }, afterMessage]);
});
