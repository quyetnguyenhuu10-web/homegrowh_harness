import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { requireRootCatalogReady } from "../src/backend/root_storage_ready.public.ts"

test("Root validates its own migrated catalog without opening Chat workspace.sqlite", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-root-catalog-owner-"))
  const catalog = join(directory, "catalog.sqlite")
  try {
    await assert.rejects(requireRootCatalogReady(catalog),
      { source: "backend", operation: "root_catalog_storage" })
    const root = new DatabaseSync(catalog)
    try {
      root.exec("CREATE TABLE conversations (id TEXT PRIMARY KEY, title TEXT, database_file TEXT)")
      await assert.rejects(requireRootCatalogReady(catalog),
        { operation: "root_catalog_storage" })
      root.exec("CREATE TABLE legacy_migration_receipts (id TEXT PRIMARY KEY, source_path TEXT NOT NULL)")
      await requireRootCatalogReady(catalog)
      root.prepare("INSERT INTO conversations VALUES (?,?,?)")
        .run("root-only", "Flat conversation", "conversation.db")
      await requireRootCatalogReady(catalog)
    } finally { root.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})
