import { test } from "node:test"
import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { createRequire } from "node:module"
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const require = createRequire(join(root, "host/desktop/package.json"))
const { build } = require("esbuild")
const output = await mkdtemp(join(tmpdir(), "hh-workspace-repository-test-bundle-"))
await build({
  entryPoints: {
    repository: join(root, "package/chat-workspace/src/backend/repository.public.ts"),
    storage_ready: join(root, "package/chat-workspace/src/backend/storage_ready.public.ts"),
    legacy_catalog: join(root, "package/chat-workspace/src/backend/legacy_catalog.public.ts"),
    legacy_manager: join(root, "package/chat-workspace/src/backend/legacy_manager.public.ts"),
  },
  outdir: output, bundle: true, platform: "node", format: "esm", outExtension: { ".js": ".mjs" },
  target: "node24", logLevel: "silent",
  nodePaths: [join(root, "package/chat-workspace/node_modules"), join(root, "host/desktop/node_modules")],
  alias: { "@hh/error-contract": join(root, "package/error_contract/error.mjs"),
    "@hh/desktop-protocol": join(root, "package/desktop_protocol/src/protocol.public.ts") },
})
const { openWorkspaceRepositoryStore, readWorkspaceRepositoryConfig } =
  await import(pathToFileURL(join(output, "repository.mjs")).href)
const { requireSplitStorageReady, requireWorkspaceStorageReady, requireWorkspaceCatalogMatch } =
  await import(pathToFileURL(join(output, "storage_ready.mjs")).href)
const { createCatalog, createLegacyWorkspaceCatalog } =
  await import(pathToFileURL(join(output, "legacy_catalog.mjs")).href)
const { createManagedConversationOwner, addRepo } =
  await import(pathToFileURL(join(output, "legacy_manager.mjs")).href)

test("separate Chat Workspace TOML resolves metadata root", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-workspace-config-"))
  try {
    const configPath = join(directory, "workspace.toml")
    await writeFile(configPath, `[storage]\nworkspace_db_directory = "./metadata"\n`)
    assert.deepEqual(await readWorkspaceRepositoryConfig(configPath), {
      workspaceRoot: resolve(directory, "metadata"), configPath,
    })
    await writeFile(configPath, `[storage]\nconversation_db_directory = "./events"\n`)
    await assert.rejects(readWorkspaceRepositoryConfig(configPath), { operation: "workspace_config" })
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("production requires both migrated indices and rejects unmatched ownership", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-required-split-"))
  const catalogPath = join(directory, "catalog.sqlite")
  const workspacePath = join(directory, "workspace.sqlite")
  try {
    await assert.rejects(requireSplitStorageReady(catalogPath, workspacePath),
      { operation: "workspace_storage" })
    const catalog = new DatabaseSync(catalogPath)
    const workspace = new DatabaseSync(workspacePath)
    try {
      catalog.exec("CREATE TABLE conversations(id TEXT PRIMARY KEY, title TEXT, database_file TEXT)")
      workspace.exec("CREATE TABLE repository_links(conversation_id TEXT PRIMARY KEY)")
      await assert.rejects(requireSplitStorageReady(catalogPath, workspacePath),
        { operation: "workspace_storage" })
      catalog.exec("CREATE TABLE legacy_migration_receipts(id TEXT PRIMARY KEY, source_path TEXT NOT NULL)")
      await requireSplitStorageReady(catalogPath, workspacePath)
      catalog.prepare("INSERT INTO conversations VALUES(?,?,?)").run("chat_1", "title", "conversation.db")
      await assert.rejects(requireSplitStorageReady(catalogPath, workspacePath),
        { operation: "workspace_storage" })
      workspace.prepare("INSERT INTO repository_links VALUES(?)").run("chat_1")
      await requireSplitStorageReady(catalogPath, workspacePath)
    } finally { catalog.close(); workspace.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("remote Root catalog is matched by trusted IDs without opening its SQLite on Chat", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-workspace-remote-catalog-"))
  const workspacePath = join(directory, "workspace.sqlite")
  const unreachableRootCatalog = join(directory, "remote-root-never-mounted", "catalog.sqlite")
  try {
    await assert.rejects(requireWorkspaceStorageReady(workspacePath),
      { operation: "workspace_storage" })
    const db = new DatabaseSync(workspacePath)
    try {
      db.exec("CREATE TABLE repository_links (conversation_id TEXT PRIMARY KEY NOT NULL)")
      db.prepare("INSERT INTO repository_links VALUES (?)").run("chat_1")
    } finally { db.close() }
    await requireWorkspaceStorageReady(workspacePath)
    assert.equal(await import("node:fs/promises").then(fs => fs.stat(unreachableRootCatalog)
      .then(() => true, () => false)), false)
    assert.doesNotThrow(() => requireWorkspaceCatalogMatch(["chat_1"], ["chat_1"]))
    assert.throws(() => requireWorkspaceCatalogMatch(["chat_1"], []),
      { operation: "workspace_storage" })
    assert.throws(() => requireWorkspaceCatalogMatch([], ["chat_1"]),
      { operation: "workspace_storage" })
    assert.throws(() => requireWorkspaceCatalogMatch(["chat_1"], ["chat_1", "chat_1"]),
      { operation: "workspace_storage" })
    assert.throws(() => requireWorkspaceCatalogMatch(["../escape"], ["../escape"]),
      { operation: "workspace_storage" })
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("migration index preserves repository/vendor/permissions/model sidecars", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-workspace-migrated-"))
  const workspaceRoot = join(directory, "metadata"), repositoryPath = join(directory, "source")
  const conversationId = "conversation_one", modelDirectory = join(workspaceRoot, conversationId)
  const repositoryFile = join(modelDirectory, "repo.json")
  await mkdir(modelDirectory, { recursive: true }); await mkdir(repositoryPath)
  const metadata = { conversation_id: conversationId, title: "Legacy preserved",
    repository: { path: repositoryPath, access: "internet_client", filesystem_access: "read_write",
      network_access: "internet_client", filesystem_mode: "workspace_rw_allow",
      host_loopback: true, read_only_folders: [repositoryPath] },
    chat_vendor: { extension_id: "custom-vendor" } }
  const original = JSON.stringify(metadata, null, 2) + "\n"
  const model = { model_id: "vendor-model", reasoning_effort: "high" }
  await writeFile(repositoryFile, original)
  await writeFile(join(modelDirectory, "model_active.json"), JSON.stringify(model))
  const index = new DatabaseSync(join(workspaceRoot, "workspace.sqlite"))
  index.exec(`CREATE TABLE repository_links (
    conversation_id TEXT PRIMARY KEY, repository_path TEXT NOT NULL,
    repository_file TEXT NOT NULL, model_directory TEXT NOT NULL,
    chat_vendor_extension_id TEXT) STRICT`)
  index.prepare("INSERT INTO repository_links VALUES (?,?,?,?,?)").run(
    conversationId, repositoryPath, repositoryFile, modelDirectory, "custom-vendor")
  index.close()
  try {
    const store = await openWorkspaceRepositoryStore({ workspaceRoot, nativeExecutable: process.execPath })
    try {
      assert.deepEqual(store.list(), [{ conversationId, repositoryPath, repositoryFile, modelDirectory,
        chat_vendor: { extension_id: "custom-vendor" } }])
      assert.deepEqual(store.get(conversationId), store.list()[0])
      assert.deepEqual(await store.readActiveModel(conversationId), model)
      assert.equal(await readFile(repositoryFile, "utf8"), original)
    } finally { store.close() }
    const reopened = await openWorkspaceRepositoryStore({ workspaceRoot, nativeExecutable: process.execPath })
    try { assert.equal(reopened.list()[0].chat_vendor.extension_id, "custom-vendor") }
    finally { reopened.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("new links and model selection write to workspace SQLite without creating conversation events", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hh-workspace-links-"))
  const workspaceRoot = join(directory, "metadata"), conversationRoot = join(directory, "events")
  const repositoryPath = join(directory, "source")
  await mkdir(repositoryPath); await mkdir(conversationRoot)
  try {
    const store = await openWorkspaceRepositoryStore({ workspaceRoot, nativeExecutable: process.execPath })
    try {
      const linked = await store.link("chat_23", repositoryPath, "vendor-abc")
      const raw = JSON.parse(await readFile(linked.repositoryFile, "utf8"))
      assert.equal(raw.conversation_id, "chat_23")
      assert.deepEqual(raw.repository, { path: repositoryPath,
        access: "none", network_access: "none", filesystem_access: "read_write" })
      assert.deepEqual(raw.chat_vendor, { extension_id: "vendor-abc" })
      assert.equal(await store.readActiveModel("chat_23"), null)
      await store.writeActiveModel("chat_23", { model_id: "model-a", reasoning_effort: "low" })
      await store.writeActiveModel("chat_23", { model_id: "model-b" })
      assert.deepEqual(await store.readActiveModel("chat_23"), { model_id: "model-b" })
      await assert.rejects(store.link("chat_23", repositoryPath), { operation: "repository_link" })
      await assert.rejects(store.link("../escape", repositoryPath), { operation: "repository_link" })
    } finally { store.close() }
    const reopened = await openWorkspaceRepositoryStore({ workspaceRoot, nativeExecutable: process.execPath })
    try {
      assert.equal(reopened.get("chat_23").repositoryPath, repositoryPath)
      assert.deepEqual(await reopened.readActiveModel("chat_23"), { model_id: "model-b" })
    } finally { reopened.close() }
    assert.deepEqual(await readdir(conversationRoot), [])
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("legacy manager/catalog callers retain nested metadata and use a single native lock owner", async () => {
  const executable = "C:/Users/HP/AppData/Local/Programs/Homegrowh Harness/bin/homegrowth_harness.exe"
  const directory = await mkdtemp(join(tmpdir(), "hh-workspace-legacy-"))
  const repositoryPath = join(directory, "repo"), databaseRoot = join(directory, "legacy-data")
  await mkdir(repositoryPath)
  const normalizer = (cause, context) => cause && typeof cause === "object" && cause.source
    ? cause : { source: context.source, operation: context.operation,
      type: "dependency_error", message: String(cause), data: context.data ?? [], causes: [] }
  const ports = { error: (operation, message, data = []) => ({
    source: "desktop", operation, type: "protocol_error", message, data, causes: [],
  }), object: x => x !== null && typeof x === "object" && !Array.isArray(x),
    filesystemModes: ["workspace_rw_deny", "workspace_rw_allow", "workspace_ro_ask"],
    normalizeError: normalizer,
    isFileLockContention: () => false,
    createNativeFileLockClient: () => ({ open: async () => { throw Error("native only when accessed") } }),
  }
  try {
    const created = await createManagedConversationOwner(normalizer).addRepo(
      repositoryPath, "old-01", databaseRoot, "sample-vendor")
    assert.deepEqual(await readFile(created.repo_json_path, "utf8").then(JSON.parse).then(x => x.chat_vendor),
      { extension_id: "sample-vendor" })
    assert.equal(typeof addRepo, "function")
    assert.equal(createLegacyWorkspaceCatalog, createCatalog)
    const catalog = createCatalog(ports)
    const owners = await catalog.readCatalog(databaseRoot, async () => [{
      repo: "repo", conversation_ids: ["old-01"], first_user_messages: { "old-01": "First input" },
    }])
    assert.equal(owners.length, 1)
    assert.equal(owners[0].id, "old-01")
    assert.equal(owners[0].repositoryPath, repositoryPath)
    assert.equal(owners[0].chat_vendor.extension_id, "sample-vendor")
    assert.equal(owners[0].title, "First input")
    assert.deepEqual(Object.keys(catalog).sort(), [
      "acquireAccess", "createConversation", "inspectReadOnlyFolders", "isFileLockContention",
      "lockFile", "ownerDatabaseFile", "pruneReadOnlyFolders", "readAccess", "readCatalog",
      "readFilesystemMode", "readHostLoopback", "readLockedFile", "readReadOnlyFolders",
      "removeConversation", "renameConversation", "saveAccess", "saveFilesystemMode",
      "saveHostLoopback", "saveReadOnlyFolders", "saveSendPermissions", "validateReadOnlyFolders",
    ].sort())
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("native lock protects workspace access, loopback, folder choice and title through unlink", async t => {
  const executable = "C:/Users/HP/AppData/Local/Programs/Homegrowh Harness/bin/homegrowth_harness.exe"
  try { await stat(executable) } catch { t.skip("Native multi-call executable is not installed"); return }
  const directory = await mkdtemp(join(tmpdir(), "hh-workspace-native-lock-"))
  const workspaceRoot = join(directory, "metadata"), repositoryPath = join(directory, "source")
  await mkdir(repositoryPath)
  try {
    const store = await openWorkspaceRepositoryStore({ workspaceRoot, nativeExecutable: executable })
    try {
      const owner = await store.link("chat_native", repositoryPath)
      const access = { id: "internet_client", filesystem_access: "read_write", network_access: "internet_client" }
      // Composer sends only a selected field/value. Chat Workspace backend
      // resolves and validates it, then commits using the existing native lock.
      await store.setPermission(owner.conversationId, "access", "internet_client", [access])
      assert.deepEqual(await store.readAccess(owner.conversationId, [access]), access)
      await store.setPermission(owner.conversationId, "filesystem_mode", "workspace_rw_deny", [access])
      assert.equal(await store.readFilesystemMode(owner.conversationId), "workspace_rw_deny")
      await store.setPermission(owner.conversationId, "host_loopback", true, [access])
      assert.equal(await store.readHostLoopback(owner.conversationId), true)
      await assert.rejects(store.setPermission(owner.conversationId, "access", "invalid", [access]),
        { operation: "set_access" })
      await assert.rejects(store.setPermission(owner.conversationId, "filesystem_mode", "invalid", [access]),
        { operation: "set_filesystem_mode" })
      await assert.rejects(store.setPermission(owner.conversationId, "host_loopback", "yes", [access]),
        { operation: "set_host_loopback" })
      assert.equal(await store.readHostLoopback(owner.conversationId), true)
      assert.deepEqual(await store.saveReadOnlyFolders(owner.conversationId, [repositoryPath]), [repositoryPath])
      assert.deepEqual(await store.readReadOnlyFolders(owner.conversationId), [repositoryPath])
      const metadata = await store.metadata(owner.conversationId)
      assert.equal(metadata.repository.network_access, "internet_client")
      await store.rename(owner.conversationId, "Renamed through lock")
      assert.equal((await store.metadata(owner.conversationId)).title, "Renamed through lock")
      const lease = await store.acquireAccess(owner.conversationId, access, true)
      assert.equal(lease.network_access, "internet_client")
      assert.equal(lease.host_loopback, true)
      assert.deepEqual(await store.readAccess(owner.conversationId, [access]), access)
      await lease.close()
      await store.unlink(owner.conversationId)
      assert.equal(store.get(owner.conversationId), null)
      assert.equal((await readdir(workspaceRoot)).some(name => name.startsWith("chat_native")), false)
    } finally { store.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test("staged unlink preserves index until ATTACH commit, rolls back and recovers a crash", async t => {
  const executable = "C:/Users/HP/AppData/Local/Programs/Homegrowh Harness/bin/homegrowth_harness.exe"
  try { await stat(executable) } catch { t.skip("Native multi-call executable is not installed"); return }
  const directory = await mkdtemp(join(tmpdir(), "hh-workspace-stage-"))
  const workspaceRoot = join(directory, "metadata"), repositoryPath = join(directory, "source")
  await mkdir(repositoryPath)
  const opts = { workspaceRoot, nativeExecutable: executable }
  try {
    let store = await openWorkspaceRepositoryStore(opts)
    const linked = await store.link("staged_01", repositoryPath, "vendor-abc")
    const sqlite = new DatabaseSync(join(workspaceRoot, "workspace.sqlite"))
    try {
      assert.equal(sqlite.prepare("PRAGMA journal_mode").get().journal_mode, "delete")
      const staged = await store.stageUnlink("staged_01")
      assert.equal(sqlite.prepare("SELECT count(*) AS n FROM repository_links WHERE conversation_id='staged_01'").get().n, 1)
      await assert.rejects(stat(linked.repositoryFile), { code: "ENOENT" })
      await assert.rejects(staged.finalize(), { operation: "repository_finalize" })
      await staged.rollback()
      assert.equal((await stat(linked.repositoryFile)).isFile(), true)
      const interrupted = await store.stageUnlink("staged_01")
      assert.equal((await stat(interrupted.stagedPath)).isDirectory(), true)
      store.close()

      // A crash during stage must recover an indexed sidecar, including vendor.
      store = await openWorkspaceRepositoryStore(opts)
      assert.equal(store.get("staged_01").chat_vendor.extension_id, "vendor-abc")
      assert.equal((await stat(linked.repositoryFile)).isFile(), true)
      await assert.rejects(stat(interrupted.stagedPath), { code: "ENOENT" })

      const committed = await store.stageUnlink("staged_01")
      // Simulate the enclosing root transaction deleting workspace + catalog.
      sqlite.prepare("DELETE FROM repository_links WHERE conversation_id=?").run("staged_01")
      assert.equal(store.get("staged_01"), null)
      await committed.finalize()
      await assert.rejects(stat(committed.stagedPath), { code: "ENOENT" })
      const fresh = await store.link("staged_02", repositoryPath)
      const crashAfterCommit = await store.stageUnlink("staged_02")
      sqlite.prepare("DELETE FROM repository_links WHERE conversation_id=?").run("staged_02")
      store.close()
      store = await openWorkspaceRepositoryStore(opts)
      assert.equal(store.get("staged_02"), null)
      await assert.rejects(stat(crashAfterCommit.stagedPath), { code: "ENOENT" })
      await assert.rejects(stat(fresh.repositoryFile), { code: "ENOENT" })
    } finally { sqlite.close(); store.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test.after(async () => { await rm(output, { recursive: true, force: true }) })
