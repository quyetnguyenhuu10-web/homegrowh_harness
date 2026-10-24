import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createConversationStore } from "../dist/index.js";

function event(index) {
    return { kind: "event", sequence: BigInt(index), timestamp_ms: BigInt(index),
        source: "provider", level: 2, type: "finished", references: [], data: { index } };
}

async function fixture(t, file = "history with arbitrary name.sqlite3") {
    const directory = await mkdtemp(join(tmpdir(), "hh-store-failover-"));
    const closers = [];
    t.after(async () => {
        for (const close of closers) close();
        await rm(directory, { recursive: true, force: true });
    });
    const metadata = { conversation_id: randomUUID(), database_file: file,
        title: "Original owner metadata", repository: { path: directory } };
    await writeFile(join(directory, "repo.json"), JSON.stringify(metadata));
    return { directory, file, metadata, closers };
}

function failureOnce(sqlMatcher, code) {
    const original = DatabaseSync.prototype.exec;
    let injected = 0;
    DatabaseSync.prototype.exec = function (sql) {
        if (injected === 0 && sqlMatcher(sql)) {
            injected += 1;
            throw Object.assign(new Error("synthetic recoverable write error"), { code });
        }
        return original.call(this, sql);
    };
    return { restore: () => { DatabaseSync.prototype.exec = original; }, count: () => injected };
}

test("a failed write snapshots WAL, replays the event, and queues concurrent writes across Store instances", async t => {
    const { directory, file, metadata, closers } = await fixture(t);
    const first = createConversationStore(), second = createConversationStore();
    const location = { directory, file };
    assert.deepEqual((await first.invoke("append", { ...location, event: event(1) })).value, { row_position: 1n });

    // Keep a reader at a previous snapshot. The subsequent committed event
    // must remain in WAL and still appear in the migrated database.
    const setup = new DatabaseSync(join(directory, file));
    setup.exec("PRAGMA journal_mode=WAL");
    setup.close();
    const reader = new DatabaseSync(join(directory, file), { readOnly: true });
    reader.exec("BEGIN");
    reader.prepare("SELECT COUNT(*) AS count FROM events").get();
    closers.push(() => { try { reader.exec("ROLLBACK"); } finally { reader.close(); } });
    assert.deepEqual((await first.invoke("append", { ...location, event: event(2) })).value, { row_position: 2n });

    const injected = failureOnce(sql => /^BEGIN IMMEDIATE$/.test(sql), "SQLITE_IOERR_WRITE");
    let replies;
    try {
        replies = await Promise.all(Array.from({ length: 32 }, (_, i) =>
            (i % 2 === 0 ? first : second).invoke("append", {
                // Some live callers still supply the legacy filename.
                directory, file: i % 2 ? "conversation.db" : file, event: event(i + 3),
            })));
    } finally { injected.restore(); }
    assert.equal(injected.count(), 1);
    replies.forEach((reply, i) => {
        assert.equal(reply.error, null, JSON.stringify(reply.error));
        assert.deepEqual(reply.value, { row_position: BigInt(i + 3) });
    });

    const pointer = JSON.parse(await readFile(join(directory, "database_owner.json"), "utf8"));
    assert.match(pointer.database_file, /^history with arbitrary name\.failover-[\w-]+\.db$/);
    assert.equal((await readFile(join(directory, "repo.json"), "utf8")), JSON.stringify(metadata),
        "the exclusively locked original repo.json remains unchanged");
    const files = await readdir(directory);
    assert.ok(files.includes(file), "original file remains present");
    assert.ok(files.includes(pointer.database_file), "published snapshot exists");

    const old = new DatabaseSync(join(directory, file), { readOnly: true });
    try { assert.equal(old.prepare("SELECT COUNT(*) AS count FROM events").get().count, 2); }
    finally { old.close(); }
    const reopened = createConversationStore();
    const read = await reopened.invoke("read_all", { directory, file: "conversation.db" });
    assert.equal(read.error, null, JSON.stringify(read.error));
    assert.deepEqual(read.value.map(row => row.data.index), Array.from({ length: 34 }, (_, i) => i + 1));
    assert.deepEqual((await reopened.invoke("get_error")).value, []);

    // A later write failure migrates from the current pointer again rather
    // than mistakenly restarting from the stale repo.json/database_file.
    const again = failureOnce(sql => sql === "BEGIN IMMEDIATE", "SQLITE_IOERR_WRITE");
    let last;
    try { last = await reopened.invoke("append", { directory, file, event: event(35) }); }
    finally { again.restore(); }
    assert.equal(again.count(), 1);
    assert.deepEqual(last.value, { row_position: 35n });
    const next = JSON.parse(await readFile(join(directory, "database_owner.json"), "utf8"));
    assert.notEqual(next.database_file, pointer.database_file);
    assert.ok((await readdir(directory)).includes(pointer.database_file), "previous active DB is preserved");
    const latest = await createConversationStore().invoke("read_all", { directory, file: "conversation.db" });
    assert.deepEqual(latest.value.map(row => row.data.index), Array.from({ length: 35 }, (_, i) => i + 1));
});

test("nonrecoverable failures never publish a new database and later writes remain usable", async t => {
    const { directory, file } = await fixture(t);
    const store = createConversationStore();
    const location = { directory, file };
    await store.invoke("append", { ...location, event: event(1) });
    const injected = failureOnce(sql => sql === "BEGIN IMMEDIATE", "SQLITE_CONSTRAINT");
    let failed;
    try { failed = await store.invoke("append", { ...location, event: event(2) }); }
    finally { injected.restore(); }
    assert.equal(failed.value, null);
    assert.equal(injected.count(), 1);
    assert.equal((await store.invoke("append", { ...location, event: event(3) })).value.row_position, 2n);
    assert.ok(!(await readdir(directory)).includes("database_owner.json"));
    assert.deepEqual((await store.invoke("read_all", location)).value.map(row => row.data.index), [1, 3]);
});

test("failed candidate replay leaves the previous DB active and never acknowledges the event", async t => {
    const { directory, file } = await fixture(t);
    const store = createConversationStore();
    const location = { directory, file };
    await store.invoke("append", { ...location, event: event(1) });
    // Validation happens inside the write transaction after the synthetic
    // first failure, so the replay is rejected in the candidate DB.
    const injected = failureOnce(sql => sql === "BEGIN IMMEDIATE", "SQLITE_IOERR_WRITE");
    let result;
    try {
        result = await store.invoke("append", { ...location,
            event: { ...event(2), sequence: 0n, type: "user_message", data: { content: "missing model" } } });
    } finally { injected.restore(); }
    assert.equal(result.value, null);
    assert.equal(result.error.operation, "failover");
    assert.equal(result.error.causes.length, 2);
    assert.ok(!(await readdir(directory)).includes("database_owner.json"));
    assert.deepEqual((await store.invoke("read_all", location)).value.map(row => row.data.index), [1]);
    assert.equal((await store.invoke("append", { ...location, event: event(3) })).value.row_position, 2n);
});

test("an unsafe database filename in either owner file fails closed", async t => {
    const { directory, file } = await fixture(t);
    const store = createConversationStore();
    await writeFile(join(directory, "database_owner.json"), JSON.stringify({ database_file: "../outside.db" }));
    const invalid = await store.invoke("append", { directory, file, event: event(1) });
    assert.equal(invalid.value, null);
    assert.match(invalid.error.message, /Invalid database_owner.json/);
    assert.deepEqual((await readdir(directory)).sort(), ["database_owner.json", "repo.json"]);
});

test("a commit result lost after SQLite committed does not duplicate idempotent delivery", async t => {
    const { directory, file } = await fixture(t);
    const store = createConversationStore();
    assert.deepEqual((await store.invoke("append_delivery", {
        directory, file, delivery_id: "delivery-a", event: event(1),
    })).value, { stored: true, duplicate: false });

    const original = DatabaseSync.prototype.exec;
    let injected = false;
    DatabaseSync.prototype.exec = function (sql) {
        const value = original.call(this, sql);
        if (sql === "COMMIT" && !injected) {
            injected = true;
            throw Object.assign(new Error("commit response lost after success"), { code: "SQLITE_IOERR_WRITE" });
        }
        return value;
    };
    let response;
    try {
        response = await store.invoke("append_delivery", {
            directory, file, delivery_id: "delivery-b", event: event(2),
        });
    } finally { DatabaseSync.prototype.exec = original; }
    assert.equal(injected, true);
    assert.equal(response.error, null, JSON.stringify(response.error));
    assert.deepEqual(response.value, { stored: true, duplicate: true });
    assert.deepEqual((await store.invoke("read_all", { directory, file })).value.map(row => row.data.index), [1, 2]);
    assert.deepEqual((await store.invoke("append_delivery", {
        directory, file, delivery_id: "delivery-b", event: event(2),
    })).value, { stored: true, duplicate: true });
});
