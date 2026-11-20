import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createConversationStore, STORE_OPERATIONS } from "../dist/index.js";

// The positional helper exercises the same public Store operations as older
// callers, with no manifest or store loader involved in the test.
const positionalArguments = {
    append: ["directory", "file", "event"],
    delete: ["directory", "file", "row_position"],
    insert_after: ["directory", "file", "row_position", "event"],
    get_error: [], read_all: ["directory", "file"],
    read_message_body: ["directory", "file"],
    read_event_page: ["directory", "file", "limit"],
    get_session_current: ["directory", "file"],
};
function testClient(store) {
    return {
        apis: Object.values(STORE_OPERATIONS).map(name => ({ name, invoke: async input =>
            ({ value: await store.invoke(name, input), error: null }) })),
        call: async (name, ...args) => {
            const names = positionalArguments[name];
            assert.ok(names, `No positional test mapping for ${name}`);
            assert.equal(names.length, args.length);
            const result = await store.invoke(name, Object.fromEntries(names.map((field, i) => [field, args[i]])));
            return name === "get_error" ? result : { value: result, error: null };
        },
    };
}

function event(sequence, type, data = {}) {
    return {
        kind: "event",
        sequence: BigInt(sequence),
        timestamp_ms: 1760000000000n + BigInt(sequence),
        source: type === "tool_result" ? "sessions" : "provider",
        level: 2,
        type,
        references: [{ type: "stream_id", value: `provider-${sequence}` }],
        data,
    };
}

function runtimeEvent(sequence, source, type, data = {}, stream = `provider-${sequence}`) {
    return {
        kind: "event",
        sequence: BigInt(sequence),
        timestamp_ms: 1760000000000n + BigInt(sequence),
        source,
        level: 2,
        type,
        references: stream === null ? [] : [{ type: "stream_id", value: stream }],
        data,
    };
}

function providerSnapshot(sequence, phase, snapshot, stream) {
    const reasoning = snapshot.reasoning_content ?? snapshot.reasoning;
    const kind = phase === "summary" ? "summary" : typeof reasoning === "string" ? "reasoning" : "content";
    return runtimeEvent(sequence, "provider", `${kind}_snapshot`, {
        phase, response: kind, [kind === "reasoning" ? "reasoning" : "content"]: reasoning ?? snapshot.content,
    }, stream);
}

function declareRequest(sequence, provider, compact = false) {
    return runtimeEvent(sequence, "session_runtime", "command_finished", {
        command: "declare_request",
        result: { compact, provider },
    }, null);
}

function userMessage(sequence, content, provider = "openai", modelId = `${provider}-model`, source = "client") {
    return runtimeEvent(sequence, source, "user_message", {
        content,
        provider,
        model_id: modelId,
    }, null);
}

async function fixture(t) {
    const directory = await mkdtemp(path.join(os.tmpdir(), "hh-database-store-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    return { directory, store: testClient(createConversationStore()) };
}

function valueOf(result) {
    assert.equal(result.error, null);
    return result.value;
}

function storeValue(result) {
    return valueOf(valueOf(result));
}

function rows(directory, file) {
    const database = new DatabaseSync(path.join(directory, file), { readOnly: true });
    try {
        const statement = database.prepare("SELECT row_position, type, source, data_json FROM events ORDER BY row_position");
        statement.setReadBigInts(true);
        return statement.all();
    } finally {
        database.close();
    }
}

test("Cancel start and final HHError survive actual SQLite reopen through existing append/page APIs", async (t) => {
    const { directory, store } = await fixture(t);
    const file = "cancel.db";
    const error = { source: "sandbox", operation: "release", type: "system_error",
        message: "Access is denied.", data: [{ api: "release", code: 5 }], causes: [] };
    for (const [sequence, type] of [[1, "cancel_started"], [2, "cancel_failed"]]) {
        const cancelEvent = runtimeEvent(sequence, "sessions", type, {
            command_id: 9n, ...(type === "cancel_failed" ? { error } : {}),
        }, null);
        if (type === "cancel_failed") { cancelEvent.error = error; cancelEvent.level = 4; }
        storeValue(await store.call("append", directory, file, cancelEvent));
    }
    const reopened = testClient(createConversationStore());
    const events = storeValue(await reopened.call("read_all", directory, file));
    assert.deepEqual(events.map(e => e.type), ["cancel_started", "cancel_failed"]);
    assert.deepEqual(events[1].data.error, error);
    assert.deepEqual(events[1].error, error);
    assert.equal(events[0].data.command_id, 9n);
    assert.deepEqual(rows(directory, file).map(row => row.type), ["cancel_started", "cancel_failed"]);
});

test("append creates the supplied database file and adds events at the end", async (t) => {
    const { directory, store } = await fixture(t);
    const file = "conversation.sqlite";
    const first = storeValue(await store.call("append", directory, file, event(1, "data", { value: "one" })));
    const second = storeValue(await store.call("append", directory, file, event(2, "tool_result", { value: "two" })));
    assert.deepEqual(first, { row_position: 1n });
    assert.deepEqual(second, { row_position: 2n });
    assert.deepEqual(rows(directory, file).map((row) => [row.row_position, row.type]), [
        [1n, "data"],
        [2n, "tool_result"],
    ]);
});

test("read_all restores persisted events in row order", async (t) => {
    const { directory, store } = await fixture(t);
    const file = "history.db";
    await store.call("append", directory, file, event(1, "data", { value: "one" }));
    await store.call("append", directory, file, event(2, "tool_result", { value: 2n }));

    const restored = storeValue(await store.call("read_all", directory, file));
    assert.equal(restored.length, 2);
    assert.equal(restored[0].sequence, 1n);
    assert.deepEqual(restored[0].data, { value: "one" });
    assert.equal(restored[1].sequence, 2n);
    assert.deepEqual(restored[1].data, { value: 2n });
});

test("SQLite history rejects malformed references and numeric fields without coercion", async (t) => {
    const { directory, store } = await fixture(t);
    const file = "invalid-event.db";
    storeValue(await store.call("append", directory, file, event(1, "data", { value: "preserved" })));
    const database = new DatabaseSync(path.join(directory, file));
    try {
        database.prepare("UPDATE events SET references_json = ? WHERE row_position = 1").run('{"type":"not-an-array"}');
        let output = valueOf(await store.call("read_all", directory, file));
        assert.equal(output.error?.source, "database");
        assert.match(output.error?.message ?? "", /references must be an array/);

        database.prepare("UPDATE events SET references_json = ?, level = ? WHERE row_position = 1")
            .run('[{"type":"stream_id","value":"provider-1"}]', "invalid-number");
        output = valueOf(await store.call("read_all", directory, file));
        assert.equal(output.error?.source, "database");
        assert.match(output.error?.message ?? "", /Invalid SQLite event level/);

        database.prepare("UPDATE events SET level = 2 WHERE row_position = 1").run();
        const recovered = storeValue(await store.call("read_all", directory, file));
        assert.deepEqual(recovered[0].data, { value: "preserved" });
        const recordedErrors = valueOf(await store.call("get_error"));
        assert.equal(recordedErrors.length, 2);
        assert.ok(recordedErrors.every(error => error.source === "database"));
    } finally {
        database.close();
    }
});

test("error field survives append and reading alongside unchanged data.error", async (t) => {
    const { directory, store } = await fixture(t);
    const file = "error-field.db";
    const original = {
        source: "sessions", operation: "request", type: "dependency_error",
        message: "Request failed", data: [{ status_code: 503n }],
        causes: [{
            source: "provider", operation: "request", type: "http_error",
            message: "HTTP 503", data: [{ body: "Service unavailable" }], causes: [],
        }],
    };
    const failed = runtimeEvent(1, "sessions", "request_finished", { turn_id: 1n, error: original });
    failed.level = 4;
    failed.error = original;
    storeValue(await store.call("append", directory, file, failed));

    const page = storeValue(await store.call("read_event_page", directory, file, 10));
    assert.deepEqual(page.events[0].error, original);
    assert.deepEqual(page.events[0].data.error, original);
    assert.equal(rows(directory, file)[0].type, "request_finished");
});

test("old conversation tables automatically gain nullable error_json without losing rows", async (t) => {
    const { directory, store } = await fixture(t);
    const file = "old-schema.db";
    const db = new DatabaseSync(path.join(directory, file));
    try {
        db.exec(`CREATE TABLE events (
          row_position INTEGER PRIMARY KEY, kind TEXT NOT NULL, sequence TEXT NOT NULL,
          timestamp_ms TEXT NOT NULL, source TEXT NOT NULL, level INTEGER NOT NULL,
          type TEXT NOT NULL, references_json TEXT NOT NULL, data_json TEXT NOT NULL,
          command_id TEXT, state TEXT, result_json TEXT, protocol_version INTEGER, exit_code INTEGER
        )`);
        db.prepare(`INSERT INTO events (row_position, kind, sequence, timestamp_ms, source,
          level, type, references_json, data_json) VALUES (1, 'event', '1', '1',
          'provider', 2, 'finished', '[]', '{}')`).run();
    } finally {
        db.close();
    }
    const native = { message: "native error", causes: [] };
    storeValue(await store.call("append", directory, file, {
        ...runtimeEvent(2, "provider", "upstream_failure"), error: native,
    }));
    const page = storeValue(await store.call("read_event_page", directory, file, 10));
    assert.equal(page.events.length, 2);
    assert.equal(page.events[0].type, "finished");
    assert.equal(page.events[0].error, undefined);
    assert.deepEqual(page.events[1].error, native);
});

test("user_message keeps optional provider metadata and requires a generic model_id", async (t) => {
    const { directory, store } = await fixture(t);
    const file = "user-schema.db";
    const missingProvider = storeValue(await store.call("append", directory, file,
        runtimeEvent(1, "client", "user_message", { content: "hello", model_id: "model-a" }, null)));
    assert.equal(missingProvider.row_position, 1n);
    const customProvider = storeValue(await store.call("append", directory, file,
        runtimeEvent(2, "client", "user_message",
            { content: "new", provider: "future-provider", model_id: "model-b" }, null)));
    assert.equal(customProvider.row_position, 2n);

    const missingModel = await store.call("append", directory, file,
        runtimeEvent(3, "client", "user_message", { content: "hello", provider: "openai" }, null));
    assert.equal(missingModel.value.value, null);
    assert.equal(missingModel.value.error.source, "database");
    assert.equal(missingModel.value.error.operation, "append");
    assert.deepEqual(storeValue(await store.call("get_session_current", directory, file)), {
        provider: "future-provider", model_id: "model-b",
        messages: [{ role: "user", content: "new" }],
    });
    const errors = valueOf(await store.call("get_error"));
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /model_id/);
});

test("get_session_current returns the latest unanswered user message and ignores later errors", async (t) => {
    const { directory, store } = await fixture(t);
    const file = "current.db";
    await store.call("append", directory, file, userMessage(1, "pending", "deepseek", "deepseek-chat"));
    await store.call("append", directory, file, runtimeEvent(2, "session_runtime", "command_failed", {
        command: "start_request",
        error: { message: "failed" },
    }, null));
    await store.call("append", directory, file, runtimeEvent(3, "provider", "failed", {
        phase: "request",
        error: { message: "provider failed" },
    }, "provider-failed"));
    await store.call("append", directory, file, runtimeEvent(4, "provider", "data", {
        phase: "request",
        raw: JSON.stringify({ choices: [], usage: { total_tokens: 12 } }),
    }, "provider-usage"));

    const current = storeValue(await store.call("get_session_current", directory, file));
    assert.deepEqual(current, {
        provider: "deepseek",
        model_id: "deepseek-chat",
        messages: [{ role: "user", content: "pending" }],
    });
});

test("get_session_current returns null after assistant has responded", async (t) => {
    const { directory, store } = await fixture(t);
    const file = "answered.db";
    await store.call("append", directory, file, userMessage(1, "answered", "openai", "gpt-test"));
    await store.call("append", directory, file, providerSnapshot(2, "request", {
        reasoning_content: "thinking",
    }, "provider-a"));

    const current = storeValue(await store.call("get_session_current", directory, file));
    assert.equal(current, null);
    const history = storeValue(await store.call("read_message_body", directory, file));
    assert.equal(history, null);
});

test("get_session_current converts the user object for each supported provider", async (t) => {
    const { directory, store } = await fixture(t);
    let sequence = 1;
    for (const provider of ["openai", "deepseek", "bonsai"]) {
        const file = `${provider}.db`;
        await store.call("append", directory, file,
            userMessage(sequence++, `ask-${provider}`, provider, `${provider}-model`));
        const current = storeValue(await store.call("get_session_current", directory, file));
        assert.deepEqual(current, {
            provider,
            model_id: `${provider}-model`,
            messages: [{ role: "user", content: `ask-${provider}` }],
        });
    }
});

test("read_message_body stops before the current user message", async (t) => {
    const { directory, store } = await fixture(t);
    const file = "history-before-current.db";
    await store.call("append", directory, file, userMessage(1, "old question", "openai", "gpt-test"));
    await store.call("append", directory, file, providerSnapshot(2, "request", {
        reasoning_content: "think ",
    }, "provider-old"));
    await store.call("append", directory, file, providerSnapshot(3, "request", {
        content: "old answer",
    }, "provider-old"));
    await store.call("append", directory, file, userMessage(4, "current question", "bonsai", "bonsai2"));
    await store.call("append", directory, file, runtimeEvent(5, "session_runtime", "command_failed", {
        command: "start_request",
    }, null));

    const body = storeValue(await store.call("read_message_body", directory, file));
    assert.deepEqual(body, {
        messages: [
            { role: "user", content: "old question" },
            { role: "assistant", reasoning: "think ", reasoning_content: "think ", content: "old answer" },
        ],
    });
});

test("read_message_body preserves reasoning fields on reasoning-only assistant messages", async (t) => {
    const { directory, store } = await fixture(t);
    const file = "reasoning-history.db";
    await store.call("append", directory, file, userMessage(1, "old question"));
    await store.call("append", directory, file, providerSnapshot(2, "request", {
        reasoning: "think ",
    }, "provider-old"));
    await store.call("append", directory, file, providerSnapshot(3, "request", {
        reasoning: "think more",
    }, "provider-old"));
    await store.call("append", directory, file, userMessage(4, "current question"));

    assert.deepEqual(storeValue(await store.call("read_message_body", directory, file)), {
        messages: [
            { role: "user", content: "old question" },
            { role: "assistant", reasoning: "think more", reasoning_content: "think more" },
        ],
    });
});

test("read_message_body uses normalized snapshot reasoning for both history aliases", async (t) => {
    const { directory, store } = await fixture(t);
    const file = "reasoning-fields.db";
    await store.call("append", directory, file, userMessage(1, "old question"));
    await store.call("append", directory, file, providerSnapshot(2, "request", {
        reasoning: "alternate reasoning", reasoning_content: "provider reasoning",
    }, "provider-old"));
    await store.call("append", directory, file, providerSnapshot(3, "request", {
        content: "answer",
    }, "provider-old"));
    await store.call("append", directory, file, userMessage(4, "current question"));

    assert.deepEqual(storeValue(await store.call("read_message_body", directory, file)), {
        messages: [
            { role: "user", content: "old question" },
            { role: "assistant", reasoning: "provider reasoning", reasoning_content: "provider reasoning", content: "answer" },
        ],
    });
});

test("read_message_body exposes legacy reasoning-only history through reasoning without losing reasoning_content", async (t) => {
    const { directory, store } = await fixture(t);
    const file = "legacy-reasoning-history.db";
    await store.call("append", directory, file, userMessage(1, "old question", "bonsai"));
    await store.call("append", directory, file, providerSnapshot(2, "request", {
        role: "assistant", content: "", reasoning_content: "think ",
    }, "provider-old"));
    await store.call("append", directory, file, providerSnapshot(3, "request", {
        reasoning_content: "think more",
    }, "provider-old"));
    await store.call("append", directory, file, runtimeEvent(4, "session_runtime", "command_finished", {
        command: "complete_request",
    }, null));
    await store.call("append", directory, file, userMessage(5, "current question", "openai"));

    assert.deepEqual(storeValue(await store.call("read_message_body", directory, file)), {
        messages: [
            { role: "user", content: "old question" },
            { role: "assistant", reasoning: "think more", reasoning_content: "think more" },
        ],
    });
});

test("read_message_body uses the latest completed compaction before current user", async (t) => {
    const { directory, store } = await fixture(t);
    const file = "compact-before-current.db";
    await store.call("append", directory, file, userMessage(1, "old", "openai", "gpt-test"));
    await store.call("append", directory, file, providerSnapshot(2, "request", { content: "old answer" }, "provider-old"));
    await store.call("append", directory, file, declareRequest(3, "deepseek", true));
    await store.call("append", directory, file, runtimeEvent(4, "provider", "started", { phase: "summary" }, "provider-c"));
    await store.call("append", directory, file, providerSnapshot(5, "summary", { content: "compact " }, "provider-c"));
    await store.call("append", directory, file, providerSnapshot(6, "summary", { content: "compact summary" }, "provider-c"));
    await store.call("append", directory, file, runtimeEvent(7, "provider", "finished", { phase: "summary" }, "provider-c"));
    await store.call("append", directory, file, userMessage(8, "after compact", "deepseek", "deepseek-chat"));
    await store.call("append", directory, file, providerSnapshot(9, "request", { content: "answer after compact" }, "provider-after"));
    await store.call("append", directory, file, userMessage(10, "current", "bonsai", "bonsai2"));

    const body = storeValue(await store.call("read_message_body", directory, file));
    assert.deepEqual(body, {
        messages: [
            { role: "user", content: "compact summary" },
            { role: "user", content: "after compact" },
            { role: "assistant", content: "answer after compact" },
        ],
    });
});

test("append_batch appends a chunk atomically and preserves event order", async (t) => {
    const { directory, store } = await fixture(t);
    const file = "batch.db";
    const result = storeValue(await store.apis.find(api => api.name === "append_batch").invoke({
        directory,
        file,
        events: [event(1, "a"), event(2, "b"), event(3, "c")],
    }));
    assert.deepEqual(result.row_positions, [1n, 2n, 3n]);
    assert.deepEqual(rows(directory, file).map(row => [row.row_position, row.type]), [
        [1n, "a"],
        [2n, "b"],
        [3n, "c"],
    ]);
});

test("read_event_page reads only rows before the supplied boundary", async (t) => {
    const { directory, store } = await fixture(t);
    const file = "page.db";
    await store.call("append", directory, file, event(1, "a"));
    await store.call("append", directory, file, event(2, "b"));
    await store.call("append", directory, file, event(3, "c"));
    await store.call("append", directory, file, event(4, "d"));

    const api = store.apis.find(candidate => candidate.name === "read_event_page");
    const page = storeValue(await api.invoke({
        directory,
        file,
        before_row_position: 4,
        limit: 2,
    }));
    assert.deepEqual(page.events.map(item => item.sequence), [2n, 3n]);
    assert.equal(page.has_older, true);
});

test("read_event_page accepts the bigint cursor returned by the previous page", async (t) => {
    const { directory, store } = await fixture(t);
    const file = "bigint-pages.db";
    const api = store.apis.find(candidate => candidate.name === "read_event_page");
    for (let sequence = 1; sequence <= 4; sequence++) {
        storeValue(await store.call("append", directory, file, event(sequence, "data")));
    }

    const latest = storeValue(await api.invoke({ directory, file, limit: 2 }));
    assert.deepEqual(latest.events.map(item => item.row_position), [3n, 4n]);
    assert.equal(latest.has_older, true);
    const older = storeValue(await api.invoke({
        directory, file, limit: 2, before_row_position: latest.events[0].row_position,
    }));
    assert.deepEqual(older.events.map(item => item.row_position), [1n, 2n]);
    assert.equal(older.has_older, false);
});

test("read_event_page preserves cursor precision above Number.MAX_SAFE_INTEGER", async (t) => {
    const { directory, store } = await fixture(t);
    const file = "large-cursors.db";
    storeValue(await store.call("append", directory, file, event(1, "data")));
    storeValue(await store.call("append", directory, file, event(2, "data")));
    const firstRow = 9007199254740993n;
    const database = new DatabaseSync(path.join(directory, file));
    try {
        database.prepare("UPDATE events SET row_position = row_position + ?").run(firstRow - 1n);
    } finally {
        database.close();
    }

    const api = store.apis.find(candidate => candidate.name === "read_event_page");
    const latest = storeValue(await api.invoke({ directory, file, limit: 1 }));
    assert.equal(latest.events[0].row_position, firstRow + 1n);
    const older = storeValue(await api.invoke({
        directory, file, limit: 1, before_row_position: latest.events[0].row_position,
    }));
    assert.equal(older.events[0].row_position, firstRow);
    assert.equal(older.events[0].sequence, 1n);
    assert.equal(older.has_older, false);
});

test("read_event_page rejects cursors outside the positive uint64 contract", async (t) => {
    const { directory, store } = await fixture(t);
    const api = store.apis.find(candidate => candidate.name === "read_event_page");
    for (const before of [0, 0n, -1, -1n, 1.5, Number.MAX_SAFE_INTEGER + 1, "1", 1n << 64n]) {
        const result = await api.invoke({ directory, file: "invalid-cursor.db", limit: 2, before_row_position: before });
        assert.equal(result.value.value, null);
        assert.equal(result.value.error.source, "database");
        assert.ok(["read_event_page", "invoke"].includes(result.value.error.operation));
        assert.match(result.value.error.message, /Invalid before_row_position|row_position is outside SQLite INTEGER range/);
    }
});

test("display cache keyset pages are complete, bounded and invalidated atomically by raw mutations", async (t) => {
    const { directory, store } = await fixture(t);
    const file = "display-cache.db";
    const byName = name => store.apis.find(api => api.name === name);
    const version = () => byName("read_display_cache_version").invoke({ directory, file });
    const latest = async (direction = "latest", anchor_id) => storeValue(await byName("read_display_cache_page")
        .invoke({ directory, file, direction, limit: 120, ...(anchor_id ? { anchor_id } : {}) }));
    const initial = storeValue(await version());
    assert.equal(initial.source_revision, "0");
    assert.equal(initial.cached_revision, null);
    assert.equal(initial.cached_mutation_epoch, null);
    storeValue(await byName("append_batch").invoke({ directory, file,
        events: Array.from({ length: 350 }, (_, i) => event(i + 1, "sample")) }));
    const source = storeValue(await version());
    const payloads = Array.from({ length: 350 }, (_, i) => ({ id: `row-${i + 1}`, row: {
        id: `row-${i + 1}`, type: "user", content: `message-${i + 1}`,
    } }));
    storeValue(await byName("replace_display_cache").invoke({ directory, file,
        revision: source.source_revision, rows: payloads }));
    assert.deepEqual((await latest()).rows.map(x => x.id), payloads.slice(-120).map(x => x.id));
    const one = await latest();
    assert.equal(one.has_older, true);
    assert.equal(one.has_newer, false);
    const two = await latest("older", one.rows[0].id);
    assert.deepEqual(two.rows.map(x => x.id), payloads.slice(110, 230).map(x => x.id));
    const three = await latest("older", two.rows[0].id);
    assert.deepEqual(three.rows.map(x => x.id), payloads.slice(0, 110).map(x => x.id));
    assert.equal(three.has_older, false);
    const back = await latest("newer", three.rows.at(-1).id);
    assert.deepEqual(back.rows.map(x => x.id), two.rows.map(x => x.id));

    storeValue(await store.call("append", directory, file, event(351, "new")));
    const stale = storeValue(await byName("read_display_cache_page").invoke({ directory, file, direction: "latest", limit: 1 }));
    assert.equal(stale.caught_up, false, "New events retain a valid prefix but must advertise the stale tail");
    const rejected = valueOf(await byName("replace_display_cache").invoke({ directory, file,
        revision: source.source_revision, rows: payloads }));
    assert.equal(rejected.value, null);
    assert.equal(rejected.error.type, "state_error");
    assert.equal(rows(directory, file).length, 351, "Rejected projection must not rewrite raw history");
    assert.deepEqual(storeValue(await version()).cached_revision, source.source_revision);

    const refreshed = storeValue(await version());
    storeValue(await byName("replace_display_cache").invoke({ directory, file,
        revision: refreshed.source_revision, rows: [...payloads, { id: "row-351", row: {
            id: "row-351", type: "user", content: "new" } }] }));
    assert.equal((await latest()).rows.at(-1).id, "row-351");
    storeValue(await store.call("delete", directory, file, 2n));
    assert.notEqual(storeValue(await version()).source_revision, refreshed.source_revision,
        "Historical mutations must invalidate page cursors");
    const expectedErrors = valueOf(await store.call("get_error"));
    assert.equal(expectedErrors.length, 1, "Rejected stale cache replacement must remain visible");
    assert.ok(expectedErrors.every(error => error.source === "database" && error.type === "state_error"));
});

test("API 18 accepts indexed tool correlations through the direct Store facade", async (t) => {
    const { directory, store } = await fixture(t);
    const file = "tool-correlations.db";
    const byName = name => store.apis.find(api => api.name === name);
    storeValue(await store.call("append", directory, file, event(1, "user_message", { content: "hello", model_id: "test-model" })));
    const version = storeValue(await byName("read_display_cache_version").invoke({ directory, file }));
    const tools = [{ id: "tool-1", run_id: "run-1", turn_id: "1", call_id: "call-1",
        snapshot_position: "1", name: "LoadTool", arguments: { group: "standard" } }];
    const applied = await byName("replace_display_cache").invoke({ directory, file,
        revision: version.source_revision, through_position: "1", mutation_epoch: version.mutation_epoch,
        terminal_revision: version.terminal_revision, rows: [], tools });
    assert.equal(applied.error, null, `API 18 must accept tools: ${JSON.stringify(applied.error)}`);
    assert.equal(storeValue(applied).rows, 0);
    const read = storeValue(await byName("read_display_cache_tool").invoke({ directory, file,
        run_id: "run-1", turn_id: "1", call_id: "call-1" }));
    assert.equal(read.name, "LoadTool");
    assert.deepEqual(read.arguments, { group: "standard" });
});

test("TerminalWrite batch retains O(1) secondary commandId routing through cache replace and delta", async (t) => {
    const { directory, store } = await fixture(t);
    const file = "terminal-batch-correlations.db";
    const byName = name => store.apis.find(api => api.name === name);
    const invoke = async (name, args) => storeValue(await byName(name).invoke({ directory, file, ...args }));
    storeValue(await store.call("append", directory, file, event(1, "user_message", { content: "batch", model_id: "test-model" })));
    const version = await invoke("read_display_cache_version", {});
    const commands = [
        { index: 0, command: "echo A", terminalId: "term-batch", commandId: 12, status: "running" },
        { index: 1, command: "echo B", terminalId: "term-batch", commandId: 13, status: "running" },
        { index: 2, command: "invalid shell", terminalId: "term-batch", status: "failed", error: { type: "native_error" } },
    ];
    const tool = { id: "batch-row", run_id: "run", turn_id: "1", call_id: "call-batch", snapshot_position: "1",
        name: "TerminalWrite", arguments: { terminalId: "term-batch", commands: commands.map(c => c.command) },
        result: { success: true, value: { batch: true, terminalId: "term-batch", commands } },
        terminal_id: "term-batch", command_id: 12 };
    await invoke("replace_display_cache", {
        revision: version.source_revision, through_position: "1", mutation_epoch: version.mutation_epoch,
        terminal_revision: version.terminal_revision, rows: [], tools: [tool],
    });
    for (const command_id of [12, 13]) {
        const found = await invoke("read_display_cache_tool", { terminal_id: "term-batch", command_id });
        assert.equal(found.id, "batch-row", `Native command ${command_id} must resolve original tool row`);
        assert.equal(found.result.value.commands.length, 3);
    }
    assert.equal(await invoke("read_display_cache_tool", { terminal_id: "term-batch", command_id: 14 }), null);
    const moved = { ...tool, command_id: 14, result: { ...tool.result, value: {
        ...tool.result.value, commands: [{ ...commands[0], commandId: 14 }],
    } } };
    await invoke("apply_display_cache_delta", {
        expected_position: "1", through_position: "1", mutation_epoch: version.mutation_epoch,
        expected_terminal_revision: version.terminal_revision, through_terminal_revision: version.terminal_revision,
        event_count: 0, terminal_count: 0, rows: [], tools: [moved],
    });
    assert.equal((await invoke("read_display_cache_tool", { terminal_id: "term-batch", command_id: 14 })).id, "batch-row");
    for (const command_id of [12, 13])
        assert.equal(await invoke("read_display_cache_tool", { terminal_id: "term-batch", command_id }), null,
            `Old native command ${command_id} mapping must be deleted atomically`);
});

test("TerminalRun routes two independent terminal IDs with commandId=1 to one durable call", async (t) => {
    const { directory, store } = await fixture(t);
    const file = "terminal-run-per-terminal.db";
    const invoke = async (name, args) => storeValue(await store.apis.find(api => api.name === name)
        .invoke({ directory, file, ...args }));
    storeValue(await store.call("append", directory, file,
        event(1, "user_message", { content: "terminal", model_id: "test-model" })));
    const version = await invoke("read_display_cache_version", {});
    const commands = [
        { index: 0, terminalId: "term-first", commandId: 1, command: "echo first", status: "completed" },
        { index: 1, terminalId: "term-second", commandId: 1, command: "echo second", status: "completed" },
    ];
    const tool = { id: "tool-terminal-run", run_id: "run-1", turn_id: "1",
        call_id: "call-1", snapshot_position: "1", name: "TerminalRun",
        arguments: { commands: commands.map(command => command.command) },
        result: { success: true, value: { batch: true, commands } },
        terminal_id: "term-first", command_id: 1 };
    await invoke("replace_display_cache", {
        revision: version.source_revision, through_position: "1",
        mutation_epoch: version.mutation_epoch, terminal_revision: version.terminal_revision,
        rows: [], tools: [tool],
    });
    for (const terminal_id of ["term-first", "term-second"]) {
        const found = await invoke("read_display_cache_tool", { terminal_id, command_id: 1 });
        assert.equal(found?.id, tool.id, `Missing original tool row for ${terminal_id}`);
    }
    assert.equal(await invoke("read_display_cache_tool", { terminal_id: "term-first", command_id: 2 }), null);
    const updated = { ...tool, result: { ...tool.result, value: {
        batch: true, commands: [commands[0]],
    } } };
    await invoke("apply_display_cache_delta", {
        expected_position: "1", through_position: "1", mutation_epoch: version.mutation_epoch,
        expected_terminal_revision: version.terminal_revision,
        through_terminal_revision: version.terminal_revision,
        event_count: 0, terminal_count: 0, rows: [], tools: [updated],
    });
    assert.equal(await invoke("read_display_cache_tool", { terminal_id: "term-second", command_id: 1 }), null);
    assert.equal((await invoke("read_display_cache_tool",
        { terminal_id: "term-first", command_id: 1 })).id, tool.id);
});

test("insert_after shifts following rows and inserts directly below the selected row", async (t) => {
    const { directory, store } = await fixture(t);
    const file = "conversation.db";
    await store.call("append", directory, file, event(1, "request_a"));
    await store.call("append", directory, file, event(3, "request_c"));
    const inserted = storeValue(await store.call("insert_after", directory, file, 1n, event(2, "tool_result")));
    assert.deepEqual(inserted, { row_position: 2n });
    assert.deepEqual(rows(directory, file).map((row) => [row.row_position, row.type]), [
        [1n, "request_a"],
        [2n, "tool_result"],
        [3n, "request_c"],
    ]);
});

test("delete removes the selected row and closes the row_position gap", async (t) => {
    const { directory, store } = await fixture(t);
    const file = "state.db";
    await store.call("append", directory, file, event(1, "a"));
    await store.call("append", directory, file, event(2, "b"));
    await store.call("append", directory, file, event(3, "c"));
    const deleted = storeValue(await store.call("delete", directory, file, 2n));
    assert.deepEqual(deleted, { row_position: 2n });
    assert.deepEqual(rows(directory, file).map((row) => [row.row_position, row.type]), [
        [1n, "a"],
        [2n, "c"],
    ]);
});

test("missing insertion/deletion row is returned through unified error and get_error", async (t) => {
    const { directory, store } = await fixture(t);
    const file = "conversation.db";
    await store.call("append", directory, file, event(1, "a"));
    const failed = valueOf(await store.call("delete", directory, file, 9n));
    assert.equal(failed.value, null);
    assert.equal(failed.error.source, "database");
    assert.equal(failed.error.operation, "delete");
    const errors = valueOf(await store.call("get_error"));
    assert.equal(errors.length, 1);
    assert.equal(errors[0].source, "database");
});
