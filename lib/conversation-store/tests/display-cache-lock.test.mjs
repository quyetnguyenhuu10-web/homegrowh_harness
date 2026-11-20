import assert from "node:assert/strict";
import { mkdtemp, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { appendEventsBatch, replaceDisplayCache, readDisplayCacheDelta, readDisplayCacheVersion,
  readDisplayCachePage, readDisplayCacheTool, readDisplayCacheRow } from
  "../dist/store_api.database.support_public.js";

test("display-cache readers never request schema-write locks while Session writer is active", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-display-cache-locked-"));
  const file = "conversation.db";
  try {
    await appendEventsBatch(directory, file, [{
      kind: "event", sequence: 1n, timestamp_ms: 1n,
      source: "test", level: 2, type: "finished", references: [],
      data: { content: "Already persisted" },
    }]);
    const version = await readDisplayCacheVersion(directory, file);
    await replaceDisplayCache(directory, file, version.source_revision, [], [], {
      through_position: "0", mutation_epoch: version.mutation_epoch,
      terminal_revision: "0",
    });
    const writer = new DatabaseSync(join(directory, file));
    try {
      // In DELETE journal mode BEGIN IMMEDIATE holds a RESERVED write lock.
      // Readers are legal, but CREATE TABLE IF NOT EXISTS is not.
      assert.equal(writer.prepare("PRAGMA journal_mode").get().journal_mode, "delete");
      writer.exec("BEGIN IMMEDIATE");
      try {
        const lockedVersion = await readDisplayCacheVersion(directory, file);
        assert.equal(lockedVersion.source_revision, "1");
        const delta = await readDisplayCacheDelta(directory, file, 256);
        assert.equal(delta.events.length, 1);
        const page = await readDisplayCachePage(directory, file, 120, "latest");
        assert.equal(page.rows.length, 0);
        assert.equal(await readDisplayCacheRow(directory, file, "not-present"), null);
        assert.equal(await readDisplayCacheTool(directory, file, { run_id: "no-run", call_id: "no-call" }), null);
      } finally { writer.exec("ROLLBACK"); }
    } finally { writer.close(); }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("first display-cache poll of a new conversation initializes its absent DB once", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-new-chat-cache-"));
  const directory = join(root, "repo", "conversation-id");
  const file = "conversation.db";
  try {
    const delta = await readDisplayCacheDelta(directory, file, 256);
    assert.equal(delta.mode, "missing");
    assert.deepEqual(delta.events, []);
    await access(join(directory, file));
    const version = await readDisplayCacheVersion(directory, file);
    assert.equal(version.source_revision, "0");
  } finally { await rm(root, { recursive: true, force: true }); }
});
