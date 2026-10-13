import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { PluginRegistry } from "@hh/plugin-loader";
import { fileURLToPath } from "node:url";

const manifestPath = fileURLToPath(new URL("../plugin.json", import.meta.url));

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
    const directory = await mkdtemp(path.join(os.tmpdir(), "hh-database-plugin-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const loaded = await new PluginRegistry().load(manifestPath);
    assert.equal(loaded.error, null);
    return { directory, plugin: loaded.value };
}

function valueOf(result) {
    assert.equal(result.error, null);
    return result.value;
}

function pluginValue(result) {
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
    const { directory, plugin } = await fixture(t);
    const file = "cancel.db";
    const error = { source: "sandbox", operation: "release", type: "system_error",
        message: "Access is denied.", data: [{ api: "release", code: 5 }], causes: [] };
    for (const [sequence, type] of [[1, "cancel_started"], [2, "cancel_failed"]]) {
        const cancelEvent = runtimeEvent(sequence, "sessions", type, {
            command_id: 9n, ...(type === "cancel_failed" ? { error } : {}),
        }, null);
        if (type === "cancel_failed") { cancelEvent.error = error; cancelEvent.level = 4; }
        pluginValue(await plugin.call("append", directory, file, cancelEvent));
    }
    const reopened = valueOf(await new PluginRegistry().load(manifestPath));
    const events = pluginValue(await reopened.call("read_all", directory, file));
    assert.deepEqual(events.map(e => e.type), ["cancel_started", "cancel_failed"]);
    assert.deepEqual(events[1].data.error, error);
    assert.deepEqual(events[1].error, error);
    assert.equal(events[0].data.command_id, 9n);
    assert.deepEqual(rows(directory, file).map(row => row.type), ["cancel_started", "cancel_failed"]);
});

test("append creates the supplied database file and adds events at the end", async (t) => {
    const { directory, plugin } = await fixture(t);
    const file = "conversation.sqlite";
    const first = pluginValue(await plugin.call("append", directory, file, event(1, "data", { value: "one" })));
    const second = pluginValue(await plugin.call("append", directory, file, event(2, "tool_result", { value: "two" })));
    assert.deepEqual(first, { row_position: 1n });
    assert.deepEqual(second, { row_position: 2n });
    assert.deepEqual(rows(directory, file).map((row) => [row.row_position, row.type]), [
        [1n, "data"],
        [2n, "tool_result"],
    ]);
});

test("read_all restores persisted events in row order", async (t) => {
    const { directory, plugin } = await fixture(t);
    const file = "history.db";
    await plugin.call("append", directory, file, event(1, "data", { value: "one" }));
    await plugin.call("append", directory, file, event(2, "tool_result", { value: 2n }));

    const restored = pluginValue(await plugin.call("read_all", directory, file));
    assert.equal(restored.length, 2);
    assert.equal(restored[0].sequence, 1n);
    assert.deepEqual(restored[0].data, { value: "one" });
    assert.equal(restored[1].sequence, 2n);
    assert.deepEqual(restored[1].data, { value: 2n });
});

test("error field survives append and reading alongside unchanged data.error", async (t) => {
    const { directory, plugin } = await fixture(t);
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
    pluginValue(await plugin.call("append", directory, file, failed));

    const page = pluginValue(await plugin.call("read_event_page", directory, file, 10));
    assert.deepEqual(page.events[0].error, original);
    assert.deepEqual(page.events[0].data.error, original);
    assert.equal(rows(directory, file)[0].type, "request_finished");
});

test("old conversation tables automatically gain nullable error_json without losing rows", async (t) => {
    const { directory, plugin } = await fixture(t);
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
    pluginValue(await plugin.call("append", directory, file, {
        ...runtimeEvent(2, "provider", "upstream_failure"), error: native,
    }));
    const page = pluginValue(await plugin.call("read_event_page", directory, file, 10));
    assert.equal(page.events.length, 2);
    assert.equal(page.events[0].type, "finished");
    assert.equal(page.events[0].error, undefined);
    assert.deepEqual(page.events[1].error, native);
});

test("user_message keeps optional provider metadata and requires a generic model_id", async (t) => {
    const { directory, plugin } = await fixture(t);
    const file = "user-schema.db";
    const missingProvider = pluginValue(await plugin.call("append", directory, file,
        runtimeEvent(1, "client", "user_message", { content: "hello", model_id: "model-a" }, null)));
    assert.equal(missingProvider.row_position, 1n);
    const customProvider = pluginValue(await plugin.call("append", directory, file,
        runtimeEvent(2, "client", "user_message",
            { content: "new", provider: "future-provider", model_id: "model-b" }, null)));
    assert.equal(customProvider.row_position, 2n);

    const missingModel = await plugin.call("append", directory, file,
        runtimeEvent(3, "client", "user_message", { content: "hello", provider: "openai" }, null));
    assert.equal(missingModel.value, null);
    assert.equal(missingModel.error.source, "plugin_loader");
    assert.equal(missingModel.error.operation, "input_validate");
    assert.deepEqual(pluginValue(await plugin.call("get_session_current", directory, file)), {
        provider: "future-provider", model_id: "model-b",
        messages: [{ role: "user", content: "new" }],
    });
    const errors = valueOf(await plugin.call("get_error"));
    assert.equal(errors.length, 0);
});

test("get_session_current returns the latest unanswered user message and ignores later errors", async (t) => {
    const { directory, plugin } = await fixture(t);
    const file = "current.db";
    await plugin.call("append", directory, file, userMessage(1, "pending", "deepseek", "deepseek-chat"));
    await plugin.call("append", directory, file, runtimeEvent(2, "session_runtime", "command_failed", {
        command: "start_request",
        error: { message: "failed" },
    }, null));
    await plugin.call("append", directory, file, runtimeEvent(3, "provider", "failed", {
        phase: "request",
        error: { message: "provider failed" },
    }, "provider-failed"));
    await plugin.call("append", directory, file, runtimeEvent(4, "provider", "data", {
        phase: "request",
        raw: JSON.stringify({ choices: [], usage: { total_tokens: 12 } }),
    }, "provider-usage"));

    const current = pluginValue(await plugin.call("get_session_current", directory, file));
    assert.deepEqual(current, {
        provider: "deepseek",
        model_id: "deepseek-chat",
        messages: [{ role: "user", content: "pending" }],
    });
});

test("get_session_current returns null after assistant has responded", async (t) => {
    const { directory, plugin } = await fixture(t);
    const file = "answered.db";
    await plugin.call("append", directory, file, userMessage(1, "answered", "openai", "gpt-test"));
    await plugin.call("append", directory, file, providerSnapshot(2, "request", {
        reasoning_content: "thinking",
    }, "provider-a"));

    const current = pluginValue(await plugin.call("get_session_current", directory, file));
    assert.equal(current, null);
    const history = pluginValue(await plugin.call("read_message_body", directory, file));
    assert.equal(history, null);
});

test("get_session_current converts the user object for each supported provider", async (t) => {
    const { directory, plugin } = await fixture(t);
    let sequence = 1;
    for (const provider of ["openai", "deepseek", "bonsai"]) {
        const file = `${provider}.db`;
        await plugin.call("append", directory, file,
            userMessage(sequence++, `ask-${provider}`, provider, `${provider}-model`));
        const current = pluginValue(await plugin.call("get_session_current", directory, file));
        assert.deepEqual(current, {
            provider,
            model_id: `${provider}-model`,
            messages: [{ role: "user", content: `ask-${provider}` }],
        });
    }
});

test("read_message_body stops before the current user message", async (t) => {
    const { directory, plugin } = await fixture(t);
    const file = "history-before-current.db";
    await plugin.call("append", directory, file, userMessage(1, "old question", "openai", "gpt-test"));
    await plugin.call("append", directory, file, providerSnapshot(2, "request", {
        reasoning_content: "think ",
    }, "provider-old"));
    await plugin.call("append", directory, file, providerSnapshot(3, "request", {
        content: "old answer",
    }, "provider-old"));
    await plugin.call("append", directory, file, userMessage(4, "current question", "bonsai", "bonsai2"));
    await plugin.call("append", directory, file, runtimeEvent(5, "session_runtime", "command_failed", {
        command: "start_request",
    }, null));

    const body = pluginValue(await plugin.call("read_message_body", directory, file));
    assert.deepEqual(body, {
        messages: [
            { role: "user", content: "old question" },
            { role: "assistant", reasoning: "think ", reasoning_content: "think ", content: "old answer" },
        ],
    });
});

test("read_message_body preserves reasoning fields on reasoning-only assistant messages", async (t) => {
    const { directory, plugin } = await fixture(t);
    const file = "reasoning-history.db";
    await plugin.call("append", directory, file, userMessage(1, "old question"));
    await plugin.call("append", directory, file, providerSnapshot(2, "request", {
        reasoning: "think ",
    }, "provider-old"));
    await plugin.call("append", directory, file, providerSnapshot(3, "request", {
        reasoning: "think more",
    }, "provider-old"));
    await plugin.call("append", directory, file, userMessage(4, "current question"));

    assert.deepEqual(pluginValue(await plugin.call("read_message_body", directory, file)), {
        messages: [
            { role: "user", content: "old question" },
            { role: "assistant", reasoning: "think more", reasoning_content: "think more" },
        ],
    });
});

test("read_message_body uses normalized snapshot reasoning for both history aliases", async (t) => {
    const { directory, plugin } = await fixture(t);
    const file = "reasoning-fields.db";
    await plugin.call("append", directory, file, userMessage(1, "old question"));
    await plugin.call("append", directory, file, providerSnapshot(2, "request", {
        reasoning: "alternate reasoning", reasoning_content: "provider reasoning",
    }, "provider-old"));
    await plugin.call("append", directory, file, providerSnapshot(3, "request", {
        content: "answer",
    }, "provider-old"));
    await plugin.call("append", directory, file, userMessage(4, "current question"));

    assert.deepEqual(pluginValue(await plugin.call("read_message_body", directory, file)), {
        messages: [
            { role: "user", content: "old question" },
            { role: "assistant", reasoning: "provider reasoning", reasoning_content: "provider reasoning", content: "answer" },
        ],
    });
});

test("read_message_body exposes legacy reasoning-only history through reasoning without losing reasoning_content", async (t) => {
    const { directory, plugin } = await fixture(t);
    const file = "legacy-reasoning-history.db";
    await plugin.call("append", directory, file, userMessage(1, "old question", "bonsai"));
    await plugin.call("append", directory, file, providerSnapshot(2, "request", {
        role: "assistant", content: "", reasoning_content: "think ",
    }, "provider-old"));
    await plugin.call("append", directory, file, providerSnapshot(3, "request", {
        reasoning_content: "think more",
    }, "provider-old"));
    await plugin.call("append", directory, file, runtimeEvent(4, "session_runtime", "command_finished", {
        command: "complete_request",
    }, null));
    await plugin.call("append", directory, file, userMessage(5, "current question", "openai"));

    assert.deepEqual(pluginValue(await plugin.call("read_message_body", directory, file)), {
        messages: [
            { role: "user", content: "old question" },
            { role: "assistant", reasoning: "think more", reasoning_content: "think more" },
        ],
    });
});

test("read_message_body uses the latest completed compaction before current user", async (t) => {
    const { directory, plugin } = await fixture(t);
    const file = "compact-before-current.db";
    await plugin.call("append", directory, file, userMessage(1, "old", "openai", "gpt-test"));
    await plugin.call("append", directory, file, providerSnapshot(2, "request", { content: "old answer" }, "provider-old"));
    await plugin.call("append", directory, file, declareRequest(3, "deepseek", true));
    await plugin.call("append", directory, file, runtimeEvent(4, "provider", "started", { phase: "summary" }, "provider-c"));
    await plugin.call("append", directory, file, providerSnapshot(5, "summary", { content: "compact " }, "provider-c"));
    await plugin.call("append", directory, file, providerSnapshot(6, "summary", { content: "compact summary" }, "provider-c"));
    await plugin.call("append", directory, file, runtimeEvent(7, "provider", "finished", { phase: "summary" }, "provider-c"));
    await plugin.call("append", directory, file, userMessage(8, "after compact", "deepseek", "deepseek-chat"));
    await plugin.call("append", directory, file, providerSnapshot(9, "request", { content: "answer after compact" }, "provider-after"));
    await plugin.call("append", directory, file, userMessage(10, "current", "bonsai", "bonsai2"));

    const body = pluginValue(await plugin.call("read_message_body", directory, file));
    assert.deepEqual(body, {
        messages: [
            { role: "user", content: "compact summary" },
            { role: "user", content: "after compact" },
            { role: "assistant", content: "answer after compact" },
        ],
    });
});

test("append_batch appends a chunk atomically and preserves event order", async (t) => {
    const { directory, plugin } = await fixture(t);
    const file = "batch.db";
    const result = pluginValue(await plugin.apis.find(api => api.name === "append_batch").invoke({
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
    const { directory, plugin } = await fixture(t);
    const file = "page.db";
    await plugin.call("append", directory, file, event(1, "a"));
    await plugin.call("append", directory, file, event(2, "b"));
    await plugin.call("append", directory, file, event(3, "c"));
    await plugin.call("append", directory, file, event(4, "d"));

    const api = plugin.apis.find(candidate => candidate.name === "read_event_page");
    const page = pluginValue(await api.invoke({
        directory,
        file,
        before_row_position: 4,
        limit: 2,
    }));
    assert.deepEqual(page.events.map(item => item.sequence), [2n, 3n]);
    assert.equal(page.has_older, true);
});

test("read_event_page accepts the bigint cursor returned by the previous page", async (t) => {
    const { directory, plugin } = await fixture(t);
    const file = "bigint-pages.db";
    const api = plugin.apis.find(candidate => candidate.name === "read_event_page");
    for (let sequence = 1; sequence <= 4; sequence++) {
        pluginValue(await plugin.call("append", directory, file, event(sequence, "data")));
    }

    const latest = pluginValue(await api.invoke({ directory, file, limit: 2 }));
    assert.deepEqual(latest.events.map(item => item.row_position), [3n, 4n]);
    assert.equal(latest.has_older, true);
    const older = pluginValue(await api.invoke({
        directory, file, limit: 2, before_row_position: latest.events[0].row_position,
    }));
    assert.deepEqual(older.events.map(item => item.row_position), [1n, 2n]);
    assert.equal(older.has_older, false);
});

test("read_event_page preserves cursor precision above Number.MAX_SAFE_INTEGER", async (t) => {
    const { directory, plugin } = await fixture(t);
    const file = "large-cursors.db";
    pluginValue(await plugin.call("append", directory, file, event(1, "data")));
    pluginValue(await plugin.call("append", directory, file, event(2, "data")));
    const firstRow = 9007199254740993n;
    const database = new DatabaseSync(path.join(directory, file));
    try {
        database.prepare("UPDATE events SET row_position = row_position + ?").run(firstRow - 1n);
    } finally {
        database.close();
    }

    const api = plugin.apis.find(candidate => candidate.name === "read_event_page");
    const latest = pluginValue(await api.invoke({ directory, file, limit: 1 }));
    assert.equal(latest.events[0].row_position, firstRow + 1n);
    const older = pluginValue(await api.invoke({
        directory, file, limit: 1, before_row_position: latest.events[0].row_position,
    }));
    assert.equal(older.events[0].row_position, firstRow);
    assert.equal(older.events[0].sequence, 1n);
    assert.equal(older.has_older, false);
});

test("read_event_page rejects cursors outside the positive uint64 contract", async (t) => {
    const { directory, plugin } = await fixture(t);
    const api = plugin.apis.find(candidate => candidate.name === "read_event_page");
    for (const before of [0, 0n, -1, -1n, 1.5, Number.MAX_SAFE_INTEGER + 1, "1", 1n << 64n]) {
        const result = await api.invoke({ directory, file: "invalid-cursor.db", limit: 2, before_row_position: before });
        assert.equal(result.value, null);
        assert.equal(result.error.source, "plugin_loader");
        assert.equal(result.error.operation, "input_validate");
        assert.ok(result.error.data[0].schema_errors.some(error => error.instancePath === "/before_row_position"));
    }
});

test("insert_after shifts following rows and inserts directly below the selected row", async (t) => {
    const { directory, plugin } = await fixture(t);
    const file = "conversation.db";
    await plugin.call("append", directory, file, event(1, "request_a"));
    await plugin.call("append", directory, file, event(3, "request_c"));
    const inserted = pluginValue(await plugin.call("insert_after", directory, file, 1n, event(2, "tool_result")));
    assert.deepEqual(inserted, { row_position: 2n });
    assert.deepEqual(rows(directory, file).map((row) => [row.row_position, row.type]), [
        [1n, "request_a"],
        [2n, "tool_result"],
        [3n, "request_c"],
    ]);
});

test("delete removes the selected row and closes the row_position gap", async (t) => {
    const { directory, plugin } = await fixture(t);
    const file = "state.db";
    await plugin.call("append", directory, file, event(1, "a"));
    await plugin.call("append", directory, file, event(2, "b"));
    await plugin.call("append", directory, file, event(3, "c"));
    const deleted = pluginValue(await plugin.call("delete", directory, file, 2n));
    assert.deepEqual(deleted, { row_position: 2n });
    assert.deepEqual(rows(directory, file).map((row) => [row.row_position, row.type]), [
        [1n, "a"],
        [2n, "c"],
    ]);
});

test("missing insertion/deletion row is returned through unified error and get_error", async (t) => {
    const { directory, plugin } = await fixture(t);
    const file = "conversation.db";
    await plugin.call("append", directory, file, event(1, "a"));
    const failed = valueOf(await plugin.call("delete", directory, file, 9n));
    assert.equal(failed.value, null);
    assert.equal(failed.error.source, "database");
    assert.equal(failed.error.operation, "delete");
    const errors = valueOf(await plugin.call("get_error"));
    assert.equal(errors.length, 1);
    assert.equal(errors[0].source, "database");
});
