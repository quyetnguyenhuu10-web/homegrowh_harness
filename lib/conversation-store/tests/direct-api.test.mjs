import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConversationStore, STORE_OPERATIONS } from "../dist/index.js";

test("direct Store API persists SQLite events and retains full HHError through get_error", async t => {
    const directory = await mkdtemp(join(tmpdir(), "hh-store-direct-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const store = createConversationStore();
    const location = { directory, file: "conversation.db" };
    const event = { kind: "event", sequence: 1n, timestamp_ms: 1n, level: 2,
        source: "provider", type: "finished", references: [], data: { detail: "retained" } };
    assert.deepEqual((await store.invoke("append", { ...location, event })).value, { row_position: 1n });
    const reopened = createConversationStore();
    assert.deepEqual((await reopened.invoke("read_all", location)).value, [{ ...event, row_position: 1n }]);
    const bad = await store.invoke("read_all", { directory: "" });
    assert.equal(bad.value, null);
    assert.equal(bad.error.source, "database");
    assert.equal(bad.error.operation, "read_all");
    assert.deepEqual(Object.keys(bad.error).sort(),
        ["source", "operation", "type", "message", "data", "causes"].sort());
    const failed = await store.invoke("delete", { ...location, row_position: 999n });
    assert.equal(failed.value, null);
    assert.equal(failed.error.source, "database");
    const diagnostic = await store.invoke("get_error");
    assert.deepEqual(diagnostic.value, [bad.error, failed.error]);
    assert.deepEqual((await store.invoke("get_error")).value, []);
    assert.deepEqual((await reopened.invoke("get_error")).value, [], "queues are owned by caller instances");
    const unsupported = await store.invoke("close_runtime");
    assert.equal(unsupported.error.type, "validation_error");
});

test("Store is standalone and provides 35 named operations including historical Send migration", async () => {
    const sourceFiles = await readdir(new URL("../src/", import.meta.url));
    for (const file of sourceFiles.filter(name => name.endsWith(".ts"))) {
        const source = await readFile(new URL(`../src/${file}`, import.meta.url), "utf8");
        assert.doesNotMatch(source, /chat-workspace|@hh\/plugin|package\/plugin|plugin\.json/, file);
    }
    assert.equal(new Set(Object.values(STORE_OPERATIONS)).size, 35);
    assert.equal(STORE_OPERATIONS.appendSessionDeliveryPrefix, "append_session_delivery_prefix");
    assert.deepEqual([
        STORE_OPERATIONS.sealSend, STORE_OPERATIONS.readSendState,
        STORE_OPERATIONS.readSendStates, STORE_OPERATIONS.readSendRawPage,
        STORE_OPERATIONS.setSendFeedback,
    ], ["seal_send", "read_send_state", "read_send_states", "read_send_raw_page", "set_send_feedback"]);
    const protocol = await readFile(new URL("../protocol.d.ts", import.meta.url), "utf8");
    assert.doesNotMatch(protocol, /\bimport\b|\bfrom\b/);
    assert.match(protocol, /export type RuntimeEvent/);
    await assert.rejects(readFile(new URL("../plugin.json", import.meta.url), "utf8"), { code: "ENOENT" });
});
