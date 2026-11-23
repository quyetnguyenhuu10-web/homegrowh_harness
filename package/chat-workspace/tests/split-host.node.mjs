import { test } from "node:test"
import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { createRequire } from "node:module"
import { mkdtemp, mkdir, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { installedExecutable } from "../../../scripts/runtime-install.mjs"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const require = createRequire(join(root, "host/desktop/package.json"))
const { build } = require("esbuild")
// Host uses import.meta.resolve for its canonical tool DSL. Keep the bundle
// under Backend so Node resolves the same package node_modules as production.
const output = join(root, "backend/dist", `.split-host-test-${process.pid}`)
await build({
  entryPoints: {
    host: join(root, "backend/src/backend/host.public.ts"),
    catalog: join(root, "backend/src/backend/catalog.ts"),
    repository: join(root, "package/chat-workspace/src/backend/repository.public.ts"),
    index_transaction: join(root, "package/chat-workspace/src/backend/link_transaction.public.ts"),
    model_policy: join(root, "package/chat-workspace/src/backend/legacy_model.public.ts"),
  },
  outdir: output, bundle: true, platform: "node", format: "esm",
  outExtension: { ".js": ".mjs" }, target: "node24", logLevel: "silent",
  alias: {
    "@hh/error-contract": join(root, "package/error_contract/error.mjs"),
    "@hh/desktop-protocol": join(root, "package/desktop_protocol/src/protocol.public.ts"),
    "@hh/conversation-store": join(root, "lib/conversation-store/src/index.ts"),
    "@hh/conversation-history-pager": join(root, "package/conversation-history-pager/src/index.ts"),
    "@hh/desktop-event-dispatcher": join(root, "package/chat-workspace/internal/event_dispatcher/src/dispatcher.public.ts"),
    "@hh/conversation-timeline/timeline": join(root, "package/conversation-timeline/src/timeline.public.ts"),
  },
  nodePaths: [
    join(root, "host/desktop/node_modules"),
    join(root, "backend/node_modules"),
    join(root, "package/chat-workspace/node_modules"),
    join(root, "lib/mcp-workspace/node_modules"),
    join(root, "lib/session-runtime-v2/node_modules"),
  ],
})
const load = name => import(pathToFileURL(join(output, name + ".mjs")).href)
const [{ createDesktopHost }, { createCatalog }, { openWorkspaceRepositoryStore },
  { deleteIndexedConversationPair }, modelPolicy] = await Promise.all(
  ["host", "catalog", "repository", "index_transaction", "model_policy"].map(load))
const { error, object } = await import(pathToFileURL(join(root,
  "package/desktop_protocol/dist/protocol.public.js")).href)
const { normalize_error } = await import(pathToFileURL(join(root,
  "package/error_contract/error.mjs")).href)
const { createConversationStore } = await import(pathToFileURL(join(root,
  "lib/conversation-store/dist/index.js")).href)

test("split owner creates, renames, deletes and reopens using both SQLite indices", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "hh-split-host-"))
  const databaseRoot = join(temporary, "root"), workspaceRoot = join(temporary, "workspace")
  const workspace = join(temporary, "repo")
  await mkdir(workspace)
  const catalogDbPath = join(databaseRoot, "catalog.sqlite")
  const config = {
    root, workspace, conversationId: "auto", databaseRoot, catalogDbPath,
    runtimePath: join(root, "configs/runtimev2.toml"),
    protocolPath: join(root, "configs/model_protocol.json"),
    nativeExecutable: installedExecutable("homegrowth_harness.exe"),
    context: () => "",
  }
  const model = { model_id: "fixture", name: "Fixture", provider: "fixture",
    reasoning_efforts: [], context_limit: 10000 }
  const database = createConversationStore()
  const modelPlugin = { async invoke(method) { return {
    value: method === "list_models" ? [model] : model, error: null } } }
  const registry = { async resolve(capability) {
    if (capability === "session.runtime") return { value: { async invoke(name) {
      throw Error("Unexpected native Session request: " + name) } }, error: null }
    return { value: capability === "database.events" ? database : modelPlugin, error: null }
  } }
  let store
  let host
  const start = async () => {
    store = await openWorkspaceRepositoryStore({ workspaceRoot,
      nativeExecutable: config.nativeExecutable })
    try {
      host = await createDesktopHost(config, registry, () => {}, undefined, undefined,
        undefined, store, { modelPolicy, deleteIndexedConversationPair })
    } catch (cause) {
      store.close()
      throw cause
    }
  }
  const count = () => {
    const rootDb = new DatabaseSync(catalogDbPath, { readOnly: true })
    const workspaceDb = new DatabaseSync(join(workspaceRoot, "workspace.sqlite"), { readOnly: true })
    try {
      return {
        root: rootDb.prepare("SELECT count(*) AS n FROM conversations").get().n,
        links: workspaceDb.prepare("SELECT count(*) AS n FROM repository_links").get().n,
      }
    } finally { rootDb.close(); workspaceDb.close() }
  }
  try {
    await createCatalog({ error, normalizeError: normalize_error })
      .readFlatCatalog(databaseRoot, catalogDbPath)
    await start()
    const first = (await host.request({ method: "bootstrap" })).selectedId
    assert.deepEqual(count(), { root: 1, links: 1 })
    assert.ok((await stat(join(databaseRoot, first))).isDirectory())
    assert.ok((await stat(join(workspaceRoot, first, "repo.json"))).isFile())
    const second = await host.request({ method: "create", repositoryPath: workspace })
    assert.notEqual(second.id, first)
    assert.deepEqual(count(), { root: 2, links: 2 })
    // Root creation is staged first. If workspace validation/linking fails,
    // the same operation must roll back the newly inserted root index row.
    await assert.rejects(host.request({ method: "create",
      repositoryPath: join(temporary, "missing-repository") }))
    assert.deepEqual(count(), { root: 2, links: 2 })
    await host.request({ method: "rename_conversation", conversationId: second.id, title: "Renamed persisted" })
    const deleted = await host.request({ method: "delete_conversation", conversationId: first })
    assert.equal(deleted.deletedId, first)
    assert.deepEqual(count(), { root: 1, links: 1 })
    await assert.rejects(stat(join(databaseRoot, first)), { code: "ENOENT" })
    await assert.rejects(stat(join(workspaceRoot, first)), { code: "ENOENT" })
    await host.close()
    host = undefined
    await start()
    const bootstrap = await host.request({ method: "bootstrap" })
    assert.deepEqual(bootstrap.conversations.map(item => ({ id: item.id, title: item.title })),
      [{ id: second.id, title: "Renamed persisted" }])
    assert.equal((await readFile(join(workspaceRoot, second.id, "repo.json"), "utf8")
      .then(JSON.parse)).conversation_id, second.id)
  } finally {
    try { await host?.close() } finally {
      await rm(temporary, { recursive: true, force: true })
    }
  }
})

test.after(async () => { await rm(output, { recursive: true, force: true }) })
