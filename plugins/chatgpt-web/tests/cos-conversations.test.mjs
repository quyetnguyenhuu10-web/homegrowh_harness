import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CosConversations } from "../src/cos-conversations.mjs";

test("Harness conversation links multiple COS session segments across compaction and restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hh-cos-segments-"));
  const path = join(dir, "sessions.json");
  const id = "harness-001";
  const first = "2026-10-20-first";
  const second = "2026-10-20-second";
  try {
    const a = new CosConversations({ path });
    assert.equal(await a.get(id), null);
    await a.set(id, first);
    assert.equal(await new CosConversations({ path }).get(id), first);
    await assert.rejects(() => a.set(id, second), /already bound/);
    await a.compacted(id, first, "Summary from previous conversation");
    assert.deepEqual(await a.getState(id), {
      active: null, segments: [first], pendingSummary: "Summary from previous conversation",
    });
    const b = new CosConversations({ path });
    assert.equal((await b.getState(id)).pendingSummary, "Summary from previous conversation");
    await b.set(id, second);
    assert.deepEqual(await b.getState(id), { active: second,
      segments: [first, second], pendingSummary: null });
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")).sessions[id].segments, [first, second]);
    assert.equal(await b.get(id), second);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("COS session store loads and migrates the pre-compaction one-to-one mapping", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hh-cos-migrate-"));
  const path = join(dir, "sessions.json");
  try {
    await writeFile(path, JSON.stringify({ version: 1, sessions: {
      "existing-hh-id": "2026-10-20-original",
    } }));
    const store = new CosConversations({ path });
    assert.deepEqual(await store.getState("existing-hh-id"), { active: "2026-10-20-original",
      segments: ["2026-10-20-original"], pendingSummary: null });
    await store.compacted("existing-hh-id", "2026-10-20-original", "Summary");
    await store.set("existing-hh-id", "2026-10-20-new");
    assert.deepEqual((await store.getState("existing-hh-id")).segments,
      ["2026-10-20-original", "2026-10-20-new"]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("owned browser HANDOFF and RESUME markers survive restart and reject duplicate compact", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hh-owned-handoff-"));
  const path = join(dir, "continuation.json"), id = "one-harness-chat";
  try {
    const store = new CosConversations({ path });
    await store.set(id, "2026-10-22-chat-a");
    const token = await store.beginCompaction(id, "2026-10-22-chat-a");
    assert.match(token, /^[A-Za-z0-9_-]{16,64}$/);
    await assert.rejects(store.beginCompaction(id, "2026-10-22-chat-a"), /already pending/);
    const restored = new CosConversations({ path });
    assert.equal((await restored.getState(id)).handoffToken, token);
    await assert.rejects(restored.compacted(id, "2026-10-22-chat-a", "Summary", "otherTokenWithLength20"),
      /another transaction/);
    await restored.compacted(id, "2026-10-22-chat-a", "Summary", token);
    assert.equal((await restored.getState(id)).pendingToken, token);
    assert.equal((await restored.getState(id)).active, null);
    await restored.set(id, "2026-10-22-chat-b");
    assert.deepEqual(await restored.getState(id), {
      active: "2026-10-22-chat-b", segments: ["2026-10-22-chat-a", "2026-10-22-chat-b"],
      pendingSummary: null,
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
