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
