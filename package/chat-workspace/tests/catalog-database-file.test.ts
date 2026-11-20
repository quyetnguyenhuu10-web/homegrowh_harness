import { expect, test } from "bun:test"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createCatalog } from "../../../backend/src/backend/catalog.js"
import { error, object, filesystemModes } from "../src/protocol.public.js"
import { normalize_error } from "@hh/error-contract"
import { createNativeFileLockClient, isFileLockContention } from "@hh/native-file-lock"
import { addRepo } from "../lib/manager_conversation/src/manager_conversation.public.js"
import { listConversations } from "@hh/conversation-list"

const { createConversation: createConversationOwner, readCatalog: readCatalogOwner } = createCatalog({
  error, object, filesystemModes, normalizeError: normalize_error,
  createNativeFileLockClient, isFileLockContention })
const createConversation = (databaseRoot: string, workspace: string, id = "new") =>
  createConversationOwner(addRepo, databaseRoot, workspace, id)
const readCatalog = (databaseRoot: string) => readCatalogOwner(databaseRoot, listConversations)

test("catalog resolves the active owner filename after repeated migration while retaining legacy metadata", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "hh-catalog-db-"))
  try {
    const workspace = join(fixture, "workspace")
    const root = join(fixture, "db")
    await mkdir(workspace)
    const owner = await createConversation(root, workspace, "test-conversation")
    expect(owner.databaseFile).toBe("conversation.db")
    const metadata = await readFile(owner.repositoryFile, "utf8")
    expect((await readCatalog(root))[0]?.databaseFile).toBe("conversation.db")

    for (const name of ["custom database.sqlite3", "migrated-again.db"]) {
      await writeFile(join(owner.directory, "database_owner.json"), JSON.stringify({ database_file: name }))
      const catalog = await readCatalog(root)
      expect(catalog[0]?.databaseFile).toBe(name)
      expect(await readFile(owner.repositoryFile, "utf8")).toBe(metadata)
    }
    await writeFile(join(owner.directory, "database_owner.json"), JSON.stringify({ database_file: "../outside.db" }))
    await expect(readCatalog(root)).rejects.toMatchObject({ operation: "list_conversations" })
  } finally {
    await rm(fixture, { recursive: true, force: true })
  }
})
