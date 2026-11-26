import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const source = path => readFileSync(resolve(root, path), "utf8")

/** Guard the live Rust Root/Workspace composition boundary. */
test("Root flat conversation catalog and Chat repository retain distinct owners", () => {
  const rootCatalog = source("session-backend/src/storage/catalog.rs")
  const rootApi = source("session-backend/src/transport/http.rs")
  const rustChat = source("workspace-backend/src/workspace_service.rs")
  const rustRootClient = source("workspace-backend/src/transport/root_endpoint_client.rs")
  const chatRepository = source("workspace-backend/src/repository/repository_store.rs")
  assert.match(rootCatalog, /pub struct Catalog\s*\{/)
  assert.doesNotMatch(rootCatalog, /native[-_]file[-_]lock|RepositoryStore|repository_links/)
  assert.match(rootApi, /\("POST", "\/v1\/conversations"\) => Route::CreateConversation/)
  assert.match(rootApi, /\("POST", "\/v1\/conversation\/delete"\) => Route::DeleteConversation/)
  assert.match(rustChat, /RepositoryStore::open\(/)
  for (const method of ["create_conversation", "delete_conversation", "rename_conversation"])
    assert.match(rustChat, new RegExp("\\." + method + "\\("))
  assert.match(rustRootClient, /create_conversation => "\/v1\/conversations"/)
  assert.match(rustRootClient, /delete_conversation => "\/v1\/conversation\/delete"/)
  assert.match(rustRootClient, /rename_conversation => "\/v1\/conversation\/title"/)
  assert.match(chatRepository, /pub struct RepositoryStore\s*\{/)
  assert.match(chatRepository, /pub async fn commit_delete\(/)
})
