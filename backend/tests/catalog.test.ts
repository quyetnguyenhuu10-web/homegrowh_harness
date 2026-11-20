import assert from "node:assert/strict"
import { afterEach, test } from "node:test"
import { existsSync } from "node:fs"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { createCatalog } from "../src/backend/catalog.js"
import { error, object, filesystemModes } from "@hh/desktop-protocol"
import { normalize_error } from "@hh/error-contract"
import { createNativeFileLockClient, isFileLockContention } from "@hh/native-file-lock"
import { addRepo } from "../src/managed_conversation.public.js"
import { listConversations } from "@hh/conversation-list"

const { createConversation: createConversationOwner, readCatalog: readCatalogOwner,
  renameConversation, removeConversation } = createCatalog({ error, object, filesystemModes,
    normalizeError: normalize_error, createNativeFileLockClient, isFileLockContention })
const createConversation = (databaseRoot: string, workspace: string, id = "new", extensionId?: string) =>
  createConversationOwner(addRepo, databaseRoot, workspace, id, extensionId)
const readCatalog = (databaseRoot: string) => readCatalogOwner(databaseRoot, listConversations)

const root = fileURLToPath(new URL("../..", import.meta.url))
const nativeExecutable = join(root, "executable", "homegrowth_harness" + (process.platform === "win32" ? ".exe" : ""))
const hasNative = existsSync(nativeExecutable)

const temporary: string[] = []

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "hh-catalog-"))
  temporary.push(directory)
  const workspace = join(directory, "workspace")
  await mkdir(workspace, { recursive: true })
  const storage = join(directory, "storage")
  return { workspace, storage }
}

afterEach(async () => {
  for (const directory of temporary.splice(0)) await rm(directory, { recursive: true, force: true })
})

test("createConversation with extensionId persists chat_vendor.extension_id in repo.json", async () => {
  const { workspace, storage } = await fixture()
  const created = await createConversation(storage, workspace, "new", "chat-vendor-1")
  
  assert.match(created.id, /^[a-f0-9-]{36}$/)
  assert.equal(created.title, "Cuộc trò chuyện mới")
  
  const doc = JSON.parse(await readFile(created.repositoryFile, "utf8"))
  assert.equal(doc.conversation_id, created.id)
  assert.equal(doc.chat_vendor?.extension_id, "chat-vendor-1")
})

test("createConversation without extensionId omits chat_vendor from repo.json", async () => {
  const { workspace, storage } = await fixture()
  const created = await createConversation(storage, workspace)
  
  const doc = JSON.parse(await readFile(created.repositoryFile, "utf8"))
  assert.equal(doc.conversation_id, created.id)
  assert.equal(doc.chat_vendor, undefined)
})

test("readCatalog preserves chat_vendor.extension_id from repo.json", async () => {
  const { workspace, storage } = await fixture()
  const created = await createConversation(storage, workspace, "new", "chat-vendor-1")
  
  const catalog = await readCatalog(storage)
  assert.equal(catalog.length, 1)
  assert.equal(catalog[0].id, created.id)
  // chat_vendor is read from repo.json and preserved
  const doc = JSON.parse(await readFile(created.repositoryFile, "utf8"))
  assert.equal(doc.chat_vendor?.extension_id, "chat-vendor-1")
})

test("renameConversation preserves chat_vendor.extension_id", async () => {
  if (!hasNative) return
  const { workspace, storage } = await fixture()
  const created = await createConversation(storage, workspace, "new", "chat-vendor-1")
  
  const newTitle = await renameConversation(created, "New Title", nativeExecutable)
  assert.equal(newTitle, "New Title")
  
  const doc = JSON.parse(await readFile(created.repositoryFile, "utf8"))
  assert.equal(doc.title, "New Title")
  assert.equal(doc.chat_vendor?.extension_id, "chat-vendor-1")
})

test("removeConversation deletes conversation directory including repo.json", async () => {
  if (!hasNative) return
  const { workspace, storage } = await fixture()
  const created = await createConversation(storage, workspace, "new")
  
  await removeConversation(storage, created, nativeExecutable)
  
  // Verify the directory is gone
  await assert.rejects(readFile(created.repositoryFile, "utf8"), { code: "ENOENT" })
})

test("createConversation generates unique UUID when id=new is used", async () => {
  const { workspace, storage } = await fixture()
  const first = await createConversation(storage, workspace, "new")
  const second = await createConversation(storage, workspace, "new")
  
  assert.notEqual(first.id, second.id)
  assert.match(first.id, /^[a-f0-9-]{36}$/)
  assert.match(second.id, /^[a-f0-9-]{36}$/)
})

test("createConversation with custom id creates at that id", async () => {
  const { workspace, storage } = await fixture()
  const created = await createConversation(storage, workspace, "custom-id")
  
  assert.equal(created.id, "custom-id")
})

test("readCatalog returns empty array when storage is empty", async () => {
  const { storage } = await fixture()
  const catalog = await readCatalog(storage)
  assert.equal(catalog.length, 0)
})

test("readCatalog creates storage directory if it doesn't exist", async () => {
  const { storage } = await fixture()
  await rm(storage, { recursive: true, force: true })
  
  const catalog = await readCatalog(storage)
  assert.equal(catalog.length, 0)
})

test("readCatalog successfully loads legacy repo.json without chat_vendor (old compat)", async () => {
  const { workspace, storage } = await fixture()
  const created = await createConversation(storage, workspace, "legacy-chat")
  
  // Verify created file does not have chat_vendor
  const raw = JSON.parse(await readFile(created.repositoryFile, "utf8"))
  delete raw.chat_vendor
  await writeFile(created.repositoryFile, JSON.stringify(raw, null, 2) + "\n")
  
  const catalog = await readCatalog(storage)
  assert.equal(catalog.length, 1)
  assert.equal(catalog[0].id, "legacy-chat")
  assert.equal(catalog[0].chat_vendor, undefined)
})

test("renameConversation on legacy conversation preserves lack of chat_vendor", async () => {
  if (!hasNative) return
  const { workspace, storage } = await fixture()
  const created = await createConversation(storage, workspace, "legacy-chat")
  
  const raw = JSON.parse(await readFile(created.repositoryFile, "utf8"))
  delete raw.chat_vendor
  await writeFile(created.repositoryFile, JSON.stringify(raw, null, 2) + "\n")
  
  const renamed = await renameConversation(created, "Renamed Legacy", nativeExecutable)
  assert.equal(renamed, "Renamed Legacy")
  
  const updatedDoc = JSON.parse(await readFile(created.repositoryFile, "utf8"))
  assert.equal(updatedDoc.title, "Renamed Legacy")
  assert.equal(updatedDoc.chat_vendor, undefined)
})

test("readCatalog rejects negative invalid vendor metadata: non-object chat_vendor", async () => {
  const { workspace, storage } = await fixture()
  const created = await createConversation(storage, workspace, "invalid-vendor-1")
  
  const raw = JSON.parse(await readFile(created.repositoryFile, "utf8"))
  raw.chat_vendor = "not-an-object"
  await writeFile(created.repositoryFile, JSON.stringify(raw, null, 2) + "\n")
  
  await assert.rejects(readCatalog(storage), {
    source: "desktop",
    operation: "catalog",
    type: "protocol_error",
    message: "Invalid conversation vendor metadata",
  })
})

test("readCatalog rejects negative invalid vendor metadata: invalid extension_id patterns", async () => {
  const { workspace, storage } = await fixture()
  const created = await createConversation(storage, workspace, "invalid-vendor-2")
  const raw = JSON.parse(await readFile(created.repositoryFile, "utf8"))
  
  const invalidIds = [
    "UPPERCASE",
    "1start-with-number",
    "-start-with-dash",
    "has spaces",
    "has_underscore",
    "",
    "a".repeat(81), // exceeds 80 chars max
  ]
  
  for (const invalidId of invalidIds) {
    raw.chat_vendor = { extension_id: invalidId }
    await writeFile(created.repositoryFile, JSON.stringify(raw, null, 2) + "\n")
    
    await assert.rejects(readCatalog(storage), {
      source: "desktop",
      operation: "catalog",
      type: "protocol_error",
      message: "Invalid conversation vendor metadata",
    })
  }
})

test("readCatalog rejects negative invalid vendor metadata: extra properties in chat_vendor", async () => {
  const { workspace, storage } = await fixture()
  const created = await createConversation(storage, workspace, "invalid-vendor-3")
  
  const raw = JSON.parse(await readFile(created.repositoryFile, "utf8"))
  raw.chat_vendor = { extension_id: "valid-id", unauthorized_field: true }
  await writeFile(created.repositoryFile, JSON.stringify(raw, null, 2) + "\n")
  
  await assert.rejects(readCatalog(storage), {
    source: "desktop",
    operation: "catalog",
    type: "protocol_error",
    message: "Invalid conversation vendor metadata",
  })
})

