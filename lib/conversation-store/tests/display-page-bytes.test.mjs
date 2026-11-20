import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serialize } from "node:v8";
import { readDisplayCacheVersion, replaceDisplayCache, readDisplayCachePage, appendEventsBatch, readEventPage, readDisplayCacheDelta, readAllEvents } from "../dist/store_api.database.support_public.js";

test("byte-bounded display pages retain every row and both navigation directions", async () => {
    const directory = await mkdtemp(join(tmpdir(), "hh-display-page-bytes-"));
    const file = "conversation.db";
    try {
        const source = Array.from({ length: 7 }, (_, index) => ({ kind: "event", sequence: BigInt(index + 1),
            timestamp_ms: BigInt(index + 1), source: "fixture", type: "large_fixture", level: 2, references: [],
            data: { text: String.fromCharCode(65 + index).repeat(3 * 1024 * 1024) } }));
        await appendEventsBatch(directory, file, source);
        const sourcePositions = [];
        let sourcePage = await readEventPage(directory, file, undefined, 120);
        for (;;) {
            assert.ok(sourcePage.events.length > 0);
            assert.ok(serialize(sourcePage).length < 16 * 1024 * 1024);
            sourcePositions.unshift(...sourcePage.events.map(event => event.row_position));
            if (!sourcePage.has_older) break;
            sourcePage = await readEventPage(directory, file, sourcePage.events[0].row_position, 120);
        }
        assert.deepEqual(sourcePositions, [1n, 2n, 3n, 4n, 5n, 6n, 7n]);
        const sourceNewer = await readEventPage(directory, file, undefined, 120, 1n);
        assert.equal(sourceNewer.events[0].row_position, 2n);
        assert.ok(sourceNewer.has_newer);
        assert.ok(serialize(sourceNewer).length < 16 * 1024 * 1024);
        const version = await readDisplayCacheVersion(directory, file);
        const rows = Array.from({ length: 7 }, (_, index) => ({ id: `row-${index}`,
            row: { id: `row-${index}`, type: "reply", content: String.fromCharCode(65 + index).repeat(3 * 1024 * 1024) } }));
        await replaceDisplayCache(directory, file, version.source_revision, rows);
        const visited = [];
        let page = await readDisplayCachePage(directory, file, 120, "latest");
        assert.ok(page.rows.length < rows.length, "limit is a count ceiling, not permission to exceed the byte budget");
        assert.equal(page.has_newer, false);
        for (;;) {
            assert.ok(serialize(page).length < 16 * 1024 * 1024);
            assert.ok(page.rows.length > 0);
            visited.unshift(...page.rows.map(row => row.id));
            if (!page.has_older) break;
            const anchor = page.rows[0].id;
            page = await readDisplayCachePage(directory, file, 120, "older", anchor);
            assert.ok(page.has_newer);
        }
        assert.deepEqual(visited, rows.map(row => row.id));
        const forward = [visited[0]];
        while (forward.length < rows.length) {
            const next = await readDisplayCachePage(directory, file, 120, "newer", forward.at(-1));
            assert.ok(next.rows.length > 0);
            assert.ok(serialize(next).length < 16 * 1024 * 1024);
            forward.push(...next.rows.map(row => row.id));
        }
        assert.deepEqual(forward, visited);
    } finally { await rm(directory, { recursive: true, force: true }); }
});

test("caller payload selection passes a >20 MiB close event without transferring or changing its history", async () => {
    const directory = await mkdtemp(join(tmpdir(), "hh-display-large-close-"));
    const file = "conversation.db", history = "H".repeat(24 * 1024 * 1024);
    try {
        await appendEventsBatch(directory, file, [
            { kind: "event", sequence: 1n, timestamp_ms: 1n, source: "session_runtime", level: 2,
                type: "command_finished", references: [{ type: "desktop_run_id", value: "r" }],
                data: { command: "close", result: { history }, state: "closed" } },
            { kind: "event", sequence: 2n, timestamp_ms: 2n, source: "host_desktop", level: 2,
                type: "user_message", references: [], data: { content: "Visible message", input_id: "input-1", model_id: "fixture", provider: "fixture" } },
        ]);
        const version = await readDisplayCacheVersion(directory, file);
        await replaceDisplayCache(directory, file, version.source_revision, []);
        // Start the projection from zero, keeping both source records untouched.
        await replaceDisplayCache(directory, file, version.source_revision, [], [], {
            through_position: "0", mutation_epoch: version.mutation_epoch, terminal_revision: "0",
        });
        await assert.rejects(readDisplayCacheDelta(directory, file, 256), error =>
            error.source === "database" && error.type === "payload_too_large");
        const page = await readDisplayCacheDelta(directory, file, 256, ["user_message"]);
        assert.deepEqual(page.events.map(event => event.row_position), [1n, 2n]);
        assert.equal(page.events[0].data, null);
        assert.equal(page.events[0].source, "session_runtime");
        assert.equal(page.events[0].type, "command_finished");
        assert.deepEqual(page.events[0].references, [{ type: "desktop_run_id", value: "r" }]);
        assert.equal(page.events[1].data.content, "Visible message");
        assert.ok(serialize(page).length < 1024 * 1024);
        const original = await readAllEvents(directory, file);
        assert.equal(original[0].data.result.history.length, history.length);
        assert.equal(original[0].data.result.history, history);
        assert.ok((await readDisplayCacheDelta(directory, file, 256, [])).events.every(event => event.data === null));
        await assert.rejects(readDisplayCacheDelta(directory, file, 256, ["user_message", "user_message"]),
            error => error.type === "validation_error");
    } finally { await rm(directory, { recursive: true, force: true }); }
});
