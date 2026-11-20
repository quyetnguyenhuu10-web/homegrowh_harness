import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createConversationStore } from "../dist/index.js";

const refs = sendId => [{ type: "desktop_run_id", value: sendId }];
function event(sequence, sendId, source, type, data) {
    return { kind: "event", sequence: BigInt(sequence), timestamp_ms: 1764000000000n + BigInt(sequence),
        source, level: 2, type, references: refs(sendId), data };
}
function user(sequence, sendId, text) {
    return event(sequence, sendId, "host_desktop", "user_message", {
        input_id: sendId, content: text, provider: "openai", model_id: "example-model",
    });
}
function delivery(id, item) { return { delivery_id: id, event: item }; }
async function success(store, operation, input) {
    const result = await store.invoke(operation, input);
    assert.equal(result.error, null, `${operation}: ${JSON.stringify(result.error)}`);
    return result.value;
}

test("raw Send copy opens only after durable EOF, preserves tool JSON and scopes successive Sends", async t => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "hh-send-copy-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const store = createConversationStore(), location = { directory, file: "test.db" };
    const first = { ...location, send_id: "send-one" }, second = { ...location, send_id: "send-two" };
    const rawArguments = { commands: [{ command: "node -v", pty: false }], options: { retries: 0, raw: true } };
    const rawResult = { success: false, value: { exit_code: 19, stdout: "unescaped\nline",
        stderr: "original error", nested: { model_text: "not a display projection" } } };
    const messages = [
        delivery("one:1", user(1, "send-one", "first user")),
        delivery("one:2", event(2, "send-one", "sessions_v2", "tool_call",
            { call_id: "call:1", name: "TerminalRun", arguments: rawArguments })),
        delivery("one:3", event(3, "send-one", "sessions_v2", "tool_result",
            { call_id: "call:1", result: rawResult })),
        delivery("one:4", event(4, "send-one", "sessions_v2", "session_finished", { final: true })),
    ];
    // A staged but uncommitted Session may already have a native finish event.
    // The DB has neither an accepted seal nor copy/feedback capability.
    assert.equal((await success(store, "read_send_state", first)).sealed, false);
    assert.equal((await store.invoke("read_send_raw_page", { ...first, limit: 2 })).error?.type,
        "state_error");
    assert.equal((await store.invoke("set_send_feedback", { ...first, feedback: "like" })).error?.type,
        "state_error");
    await success(store, "stage_session_delivery_chunk", { ...location, session_id: "send-one",
        chunk_index: 0, deliveries: messages.slice(0, 2), terminals: [] });
    await success(store, "stage_session_delivery_chunk", { ...location, session_id: "send-one",
        chunk_index: 1, deliveries: messages.slice(2), terminals: [{
            stream_id: "tty-one", cursor: 1, terminal_id: "term-one", command_id: 1,
            bytes_base64: Buffer.from("actual terminal bytes").toString("base64"), completed: false,
        }, {
            stream_id: "tty-one", cursor: 2, terminal_id: "term-one", command_id: 1,
            bytes_base64: "", completed: true,
        }] });
    assert.equal((await success(store, "read_send_state", first)).sealed, false);
    assert.deepEqual(await success(store, "seal_send", first), {
        sealed: false, through_position: null, event_count: 0,
    });
    await success(store, "commit_session_delivery", { ...location, session_id: "send-one" });
    const terminal = await success(store, "read_terminal_stream", {
        ...location, terminal_id: "term-one", command_id: 1,
    });
    assert.equal(terminal.completed, true, "native PTY finish must be in DB before host seals");
    const receipt = await success(store, "seal_send", first);
    assert.deepEqual(receipt, { sealed: true, through_position: "4", event_count: 4 });
    assert.deepEqual(await success(store, "seal_send", first), receipt, "seal retry is idempotent");

    await success(store, "append_batch", { ...location, events: [
        user(5, "send-two", "second user"),
        event(6, "send-two", "sessions_v2", "tool_result", { another: true }),
    ] });
    const secondReceipt = await success(store, "seal_send", second);
    assert.deepEqual(secondReceipt, { sealed: true, through_position: "6", event_count: 2 });
    const firstPage = await success(store, "read_send_raw_page", { ...first, limit: 2 });
    assert.equal(firstPage.has_more, true);
    assert.equal(firstPage.next_cursor, "2:0");
    const secondPage = await success(store, "read_send_raw_page", { ...first,
        after_row_position: 2n, after_char_offset: 0, limit: 2 });
    assert.equal(secondPage.has_more, false);
    const original = (firstPage.text + secondPage.text).trimEnd().split("\n").map(JSON.parse);
    assert.deepEqual(original.map(row => row.type),
        ["user_message", "tool_call", "tool_result", "session_finished"]);
    assert.equal(original[0].data.content, "first user");
    assert.deepEqual(original[1].data.arguments, rawArguments);
    assert.deepEqual(original[2].data.result, rawResult,
        "copy reads original persisted JSON, not rendered tool projection");
    assert.equal(original.every(row => row.references.some(ref => ref.value === "send-one")), true);
    assert.equal(original[3].row_position, receipt.through_position);
    assert.deepEqual((await success(store, "read_send_raw_page", { ...second, limit: 10 }))
        .text.trimEnd().split("\n").map(line => JSON.parse(line).type), ["user_message", "tool_result"]);
});

test("Send feedback is mutually exclusive, reversible, durable and independent per Send", async t => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "hh-send-feedback-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const store = createConversationStore(), location = { directory, file: "feedback.db" };
    for (const [index, send] of ["A", "B"].entries()) {
        await success(store, "append", { ...location, event: user(index + 1, send, `user-${send}`) });
        await success(store, "seal_send", { ...location, send_id: send });
    }
    assert.deepEqual(await success(store, "set_send_feedback",
        { ...location, send_id: "A", feedback: "like" }), { feedback: "like" });
    assert.deepEqual(await success(store, "set_send_feedback",
        { ...location, send_id: "A", feedback: "dislike" }), { feedback: "dislike" });
    const reopened = createConversationStore();
    assert.deepEqual(await success(reopened, "read_send_state", { ...location, send_id: "A" }), {
        sealed: true, through_position: "1", feedback: "dislike",
    });
    assert.equal((await success(reopened, "read_send_state", { ...location, send_id: "B" })).feedback, null);
    assert.deepEqual(await success(reopened, "set_send_feedback",
        { ...location, send_id: "A", feedback: null }), { feedback: null });
    assert.equal((await success(createConversationStore(), "read_send_state",
        { ...location, send_id: "A" })).feedback, null);
    assert.equal((await store.invoke("set_send_feedback",
        { ...location, send_id: "B", feedback: "both" })).error?.type, "validation_error");
    const unsealed = await success(store, "seal_send", { ...location, send_id: "missing" });
    assert.equal(unsealed.sealed, false);
});

test("final handoff marker seals atomically with the last SQLite/terminal commit, never on active prefix", async t => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "hh-send-final-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const store = createConversationStore(), location = { directory, file: "handoff.db" };
    const sendId = "send-handoff", identity = { ...location, send_id: sendId };
    const userRow = delivery("handoff-user", user(1, sendId, "hello"));
    const marker = delivery("handoff-end", event(4, sendId,
        "chat_workspace", "send_handoff_ready", { version: 1 }));
    // This may be replayed in the native live-prefix queue; it alone is
    // insufficient to authorize copy and feedback.
    await success(store, "append_session_delivery_prefix", { ...location, deliveries: [userRow] });
    assert.equal((await success(store, "read_send_state", identity)).sealed, false);
    await success(store, "stage_session_delivery_chunk", {
        ...location, session_id: sendId, chunk_index: 0,
        deliveries: [
            userRow,
            delivery("handoff-native-end", event(2, sendId, "sessions_v2",
                "session_finished", { completed: true })),
            delivery("handoff-final-result", event(3, sendId, "chat_workspace",
                "file_changes", { original: ["a", "b"] })),
            marker,
        ],
        terminals: [{
            stream_id: "session-terminal", cursor: 1, terminal_id: "term-handoff",
            command_id: 1, bytes_base64: "", completed: true,
        }],
    });
    let startCommit;
    const held = new Promise(resolve => { startCommit = resolve });
    const future = (async () => { await held; return success(store, "commit_session_delivery",
        { ...location, session_id: sendId }) })();
    assert.equal((await success(store, "read_send_state", identity)).sealed, false,
        "native EOF and even a fsynced worker journal do not provide DB completion");
    startCommit();
    assert.deepEqual(await future, { events: 3, terminals: 1 });
    const opened = createConversationStore();
    assert.deepEqual(await success(opened, "read_send_state", identity), {
        sealed: true, through_position: "4", feedback: null,
    });
    const page = await success(opened, "read_send_raw_page", { ...identity, limit: 10 });
    assert.deepEqual(page.text.trimEnd().split("\n").map(line => JSON.parse(line).type),
        ["user_message", "session_finished", "file_changes"]);
    assert.equal((await success(opened, "read_terminal_stream", {
        ...location, terminal_id: "term-handoff", command_id: 1,
    })).completed, true);
    assert.deepEqual(await success(opened, "read_send_states", {
        ...location, send_ids: [sendId, "never-completed"],
    }), {
        [sendId]: { sealed: true, through_position: "4", feedback: null },
        "never-completed": { sealed: false, through_position: null, feedback: null },
    });
});

test("failed terminal handoff rolls back seal and marker with all event writes", async t => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "hh-send-failed-seal-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const store = createConversationStore(), location = { directory, file: "atomic.db" };
    await success(store, "stage_session_delivery_chunk", {
        ...location, session_id: "send-fail", chunk_index: 0,
        deliveries: [
            delivery("fail:user", user(1, "send-fail", "hello")),
            delivery("fail:ready", event(2, "send-fail", "chat_workspace",
                "send_handoff_ready", { version: 1 })),
        ],
        terminals: [{
            stream_id: "bad-terminal", cursor: 8, terminal_id: "term-fail",
            command_id: 1, bytes_base64: "", completed: true,
        }],
    });
    assert.equal((await store.invoke("commit_session_delivery", {
        ...location, session_id: "send-fail",
    })).error?.type, "state_error");
    assert.equal((await success(store, "read_send_state", {
        ...location, send_id: "send-fail",
    })).sealed, false);
    assert.deepEqual(await success(store, "read_all", location), []);
});

test("one oversized original tool JSON streams in Unicode-safe bounded pages with no truncation", async t => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "hh-send-large-copy-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const store = createConversationStore(), location = { directory, file: "large.db" };
    const sendId = "large-tool", identity = { ...location, send_id: sendId };
    const original = "🚀".repeat(400_000); // >3 transport pages in one original JSON field.
    await success(store, "append_batch", { ...location, events: [
        user(1, sendId, "large result"),
        event(2, sendId, "sessions_v2", "tool_result", { call_id: "giant", result: { original } }),
    ] });
    await success(store, "seal_send", identity);
    const parts = [];
    let position, offset = 0;
    for (let pages = 0; pages < 200; pages++) {
        const page = await success(store, "read_send_raw_page", {
            ...identity, limit: 32,
            ...(position === undefined ? {} : { after_row_position: BigInt(position), after_char_offset: offset }),
        });
        assert.ok(Buffer.byteLength(page.text, "utf8") <= 512 * 1024, "each page fits a bounded transport frame");
        assert.ok(page.text.length > 0, "cursor must always make forward progress");
        parts.push(page.text);
        if (!page.has_more) break;
        assert.match(page.next_cursor, /^[1-9]\d*:(?:0|[1-9]\d*)$/);
        const next = page.next_cursor.split(":");
        position = next[0];
        offset = Number(next[1]);
        assert.ok(Number.isSafeInteger(offset));
        if (pages === 199) assert.fail("oversized raw Send never completed its pagination");
    }
    const actual = parts.join("").trimEnd().split("\n").map(JSON.parse);
    assert.deepEqual(actual.map(row => row.type), ["user_message", "tool_result"]);
    assert.equal(actual[1].data.result.original, original, "Unicode across chunk boundaries must remain intact");
    assert.ok(parts.length > 3, "the single tool result spans multiple bounded transport frames");
});

test("a recoverable feedback write failure retains the Send seal through SQLite file failover", async t => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "hh-send-feedback-failover-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const location = { directory, file: "feedback-failover.db" };
    await writeFile(path.join(directory, "repo.json"), JSON.stringify({
        conversation_id: "temp-send-feedback", database_file: location.file,
        repository: { path: directory },
    }));
    const store = createConversationStore();
    await success(store, "append", { ...location, event: user(1, "recover", "user prompt") });
    await success(store, "seal_send", { ...location, send_id: "recover" });
    const original = DatabaseSync.prototype.exec;
    let injected = false;
    DatabaseSync.prototype.exec = function (sql) {
        if (!injected && sql === "BEGIN IMMEDIATE") {
            injected = true;
            throw Object.assign(new Error("synthetic write error"), { code: "SQLITE_IOERR_WRITE" });
        }
        return original.call(this, sql);
    };
    try {
        assert.deepEqual(await success(store, "set_send_feedback", {
            ...location, send_id: "recover", feedback: "like",
        }), { feedback: "like" });
    } finally { DatabaseSync.prototype.exec = original; }
    assert.equal(injected, true);
    assert.ok(JSON.parse(await readFile(path.join(directory, "database_owner.json"), "utf8")).database_file
        .includes(".failover-"));
    const state = await success(createConversationStore(), "read_send_state", {
        ...location, send_id: "recover",
    });
    assert.deepEqual(state, { sealed: true, through_position: "1", feedback: "like" });
});
