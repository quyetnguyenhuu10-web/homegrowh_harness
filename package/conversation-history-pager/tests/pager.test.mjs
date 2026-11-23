import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadLatestPage, loadPage, HistoryPagerError } from "../dist/index.js";

async function fixture(rowCount = 265) {
  const root = await mkdtemp(join(tmpdir(), "hh-db-pager-"));
  const repo = "repository";
  const conversationId = "conv-1";
  const directory = join(root, repo, conversationId);
  await mkdir(directory, { recursive: true });
  const metadata = { conversation_id: conversationId, repository: { path: join(root, repo) } };
  await writeFile(join(directory, "repo.json"), JSON.stringify(metadata));
  const filename = join(directory, "conversation.db");
  const db = new DatabaseSync(filename);
  db.exec(`CREATE TABLE display_cache_version (id INTEGER PRIMARY KEY,
    source_revision TEXT, cached_revision TEXT, mutation_epoch TEXT,
    cached_mutation_epoch TEXT, terminal_revision TEXT, cached_terminal_revision TEXT);
    INSERT INTO display_cache_version VALUES (1,'a','a','e','e','t','t');
    CREATE TABLE display_cache_rows (ordinal INTEGER PRIMARY KEY, row_id TEXT UNIQUE, row_json TEXT);`);
  const insert = db.prepare("INSERT INTO display_cache_rows (ordinal, row_id, row_json) VALUES (?, ?, ?)");
  for (let id = 1; id <= rowCount; id++)
    insert.run(id, `row-${id}`, JSON.stringify({ id: `row-${id}`, content: `message-${id}` }));
  db.close();
  return { root, repo, conversationId, directory, filename,
    close: () => rm(root, { recursive: true, force: true }) };
}

test("five-argument SDK pages by first/last DB row IDs; no runtime, RAM, or config required", async () => {
  const f = await fixture();
  try {
    const before = await stat(f.filename);
    const latest = await loadLatestPage(f.conversationId, f.repo, f.root);
    assert.equal(latest.rows.length, 120);
    assert.deepEqual(latest.currentPage, { firstRowId: "row-146", lastRowId: "row-265" });
    assert.equal(latest.hasOld, true);
    assert.equal(latest.hasNew, false);
    assert.equal(latest.caughtUp, true);
    const old = await loadPage(f.conversationId, f.repo, latest.currentPage, "old", f.root);
    assert.equal(old.rows.length, 120);
    assert.deepEqual(old.currentPage, { firstRowId: "row-26", lastRowId: "row-145" });
    assert.equal(old.hasOld, true);
    assert.equal(old.hasNew, true);
    const earliest = await loadPage(f.conversationId, f.repo, old.currentPage, "old", f.root);
    assert.deepEqual(earliest.rows.map(row => row.id), Array.from({ length: 25 }, (_, i) => `row-${i + 1}`));
    assert.equal(earliest.hasOld, false);
    const forward = await loadPage(f.conversationId, f.repo, earliest.currentPage, "new", f.root);
    assert.deepEqual(forward.rows.map(row => row.id), old.rows.map(row => row.id));
    const beyond = await loadPage(f.conversationId, f.repo, latest.currentPage, "new", f.root);
    assert.deepEqual(beyond.rows, []);
    assert.equal(beyond.currentPage, null);
    assert.equal((await stat(f.filename)).mtimeMs, before.mtimeMs);
    assert.deepEqual((await readdir(f.directory)).sort(), ["conversation.db", "repo.json"]);
  } finally { await f.close(); }
});

test("invalid row cursor fails without falling back to latest", async () => {
  const f = await fixture(2);
  try {
    await assert.rejects(loadPage(f.conversationId, f.repo,
      { firstRowId: "deleted-row", lastRowId: "row-2" }, "old", f.root),
    cause => cause instanceof HistoryPagerError && cause.code === "INVALID_CURSOR");
    await assert.rejects(loadPage(f.conversationId, f.repo,
      { firstRowId: "row-1", lastRowId: "deleted-row" }, "new", f.root),
    cause => cause instanceof HistoryPagerError && cause.code === "INVALID_CURSOR");
  } finally { await f.close(); }
});

test("database owner pointer overrides default filename without writing or creating a DB", async () => {
  const f = await fixture(3);
  try {
    const moved = join(f.directory, "active.db");
    const { rename } = await import("node:fs/promises");
    await rename(f.filename, moved);
    await writeFile(join(f.directory, "database_owner.json"), JSON.stringify({ database_file: "active.db" }));
    assert.equal((await loadLatestPage(f.conversationId, f.repo, f.root)).rows.length, 3);
    await writeFile(join(f.directory, "database_owner.json"), JSON.stringify({ database_file: "../escape.db" }));
    await assert.rejects(loadLatestPage(f.conversationId, f.repo, f.root),
      cause => cause instanceof HistoryPagerError && cause.code === "INVALID_STORAGE");
    assert.deepEqual((await readdir(f.directory)).sort(), ["active.db", "database_owner.json", "repo.json"]);
  } finally { await f.close(); }
});

test("repository identity and config-independent DB root are validated", async () => {
  const f = await fixture(3);
  try {
    assert.equal((await loadLatestPage(f.conversationId, join(f.root, f.repo), f.root)).rows.length, 3);
    await assert.rejects(loadLatestPage(f.conversationId, "..", f.root),
      cause => cause instanceof HistoryPagerError && cause.code === "INVALID_ARGUMENT");
    await assert.rejects(loadLatestPage(f.conversationId, "wrong-repo", f.root));
    await assert.rejects(loadLatestPage("../escape", f.repo, f.root),
      cause => cause instanceof HistoryPagerError && cause.code === "INVALID_ARGUMENT");
    const empty = await mkdtemp(join(tmpdir(), "hh-other-db-"));
    try { await assert.rejects(loadLatestPage(f.conversationId, f.repo, empty)); }
    finally { await rm(empty, { recursive: true, force: true }); }
  } finally { await f.close(); }
});

test("invalidated cache fails; valid but lagging prefix exposes caughtUp false", async () => {
  const f = await fixture(4);
  try {
    const db = new DatabaseSync(f.filename);
    db.exec("UPDATE display_cache_version SET source_revision = 'new'");
    db.close();
    assert.equal((await loadLatestPage(f.conversationId, f.repo, f.root)).caughtUp, false);
    const other = new DatabaseSync(f.filename);
    other.exec("UPDATE display_cache_version SET mutation_epoch = 'mutated'");
    other.close();
    await assert.rejects(loadLatestPage(f.conversationId, f.repo, f.root),
      cause => cause instanceof HistoryPagerError && cause.code === "CACHE_NOT_MATERIALIZED");
  } finally { await f.close(); }
});

test("flat root catalog paginates by conversation ID without repository metadata", async () => {
  const f = await fixture(245);
  try {
    const flat = join(f.root, f.conversationId);
    await rename(f.directory, flat);
    await rm(join(flat, "repo.json"));
    const catalog = new DatabaseSync(join(f.root, "catalog.sqlite"));
    catalog.exec("CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL, database_file TEXT NOT NULL)");
    catalog.prepare("INSERT INTO conversations VALUES (?,?,?)")
      .run(f.conversationId, "A flat conversation", "conversation.db");
    catalog.close();
    const latest = await loadLatestPage(f.conversationId, "", f.root);
    assert.deepEqual(latest.currentPage, { firstRowId: "row-126", lastRowId: "row-245" });
    const previous = await loadPage(f.conversationId, "", latest.currentPage, "old", f.root);
    assert.deepEqual(previous.currentPage, { firstRowId: "row-6", lastRowId: "row-125" });
    assert.equal(previous.hasOld, true);
    assert.equal((await loadPage(f.conversationId, "", previous.currentPage, "old", f.root)).rows.length, 5);
    assert.deepEqual((await readdir(flat)), ["conversation.db"]);
  } finally { await f.close(); }
});

test("flat pages follow an explicitly configured root catalog path", async () => {
  const f = await fixture(130);
  try {
    const flat = join(f.root, f.conversationId);
    await rename(f.directory, flat);
    await rm(join(flat, "repo.json"));
    const indexDirectory = join(f.root, "index");
    await mkdir(indexDirectory);
    const catalogPath = join(indexDirectory, "root-index.sqlite");
    const catalog = new DatabaseSync(catalogPath);
    try {
      catalog.exec("CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL, database_file TEXT NOT NULL)");
      catalog.prepare("INSERT INTO conversations VALUES(?,?,?)")
        .run(f.conversationId, "Custom index", "conversation.db");
    } finally { catalog.close(); }
    // The default path does not exist: reading the custom catalog is required.
    await assert.rejects(loadLatestPage(f.conversationId, "", f.root));
    const latest = await loadLatestPage(f.conversationId, "", f.root, catalogPath);
    assert.equal(latest.rows.length, 120);
    const older = await loadPage(f.conversationId, "", latest.currentPage, "old", f.root, catalogPath);
    assert.equal(older.rows.length, 10);
    await assert.rejects(loadLatestPage(f.conversationId, "", f.root, join(f.root, "..", "outside.sqlite")),
      cause => cause instanceof HistoryPagerError && cause.code === "INVALID_STORAGE");
  } finally { await f.close(); }
});
