import { expect, test } from "bun:test"
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { basename, join, resolve } from "node:path"
import { createDesktopHost } from "./legacy_host_fixture.js"
import { readConfig } from "../src/backend/config.js"
import { createLegacyWorkspaceCatalog } from "../../package/chat-workspace/src/backend/legacy_catalog.public.js"
import { error, object, filesystemModes } from "@hh/desktop-protocol"
import { normalize_error } from "@hh/error-contract"
import { createNativeFileLockClient, isFileLockContention } from "@hh/native-file-lock"
import { listConversations } from "@hh/conversation-list"
import type { PluginHandle, PluginRegistry } from "../../package/chat-workspace/internal/session/dist/session.public.js"
import type { Bootstrap, HostEvent } from "@hh/desktop-protocol"

const legacy = createLegacyWorkspaceCatalog({ error, object, filesystemModes,
  normalizeError: normalize_error, createNativeFileLockClient, isFileLockContention })
const { acquireAccess, removeConversation } = legacy
const readCatalog = (directory: string) => legacy.readCatalog(directory, listConversations)

const root = resolve(import.meta.dir, "../..")
const success = (value: unknown) => ({ value, error: null })
const fixtureModel = { model_id: "fixture", name: "Fixture", provider: "fixture",
  reasoning_efforts: [], context_limit: 8000 }

async function fixture() {
  await mkdir(join(root, ".verify-audit"), { recursive: true })
  const temporary = await mkdtemp(join(root, ".verify-audit", "desktop-delete-"))
  const workspace = join(temporary, "working-repo")
  await mkdir(workspace)
  const config = await readConfig({ root, workspace, databaseRoot: join(temporary, "db"),
    runtimePath: join(root, "configs", "runtimev2.toml") })
  const model: PluginHandle = { async invoke(name) {
    return success(name === "list_models" ? [fixtureModel] : fixtureModel)
  } }
  const database: PluginHandle = { async invoke(name) {
    throw Error(`Unexpected DB request: ${name}`)
  } }
  const registry: PluginRegistry = { async resolve(capability) {
    return { value: capability === "database.events" ? database : model, error: null }
  } }
  const events: HostEvent[] = []
  let host = await createDesktopHost(config, registry, event => events.push(event),
    undefined, undefined)
  return { temporary, workspace, config, events,
    host: () => host,
    async restart() { await host.close(); host = await createDesktopHost(config, registry,
      event => events.push(event), undefined, undefined) },
    async close() { await host.close(); await rm(temporary, { recursive: true, force: true }) },
  }
}


test("conversation database path is resolved from the backend owner by ID, including a changed database pointer", async () => {
  const f = await fixture()
  try {
    const selected = (await f.host().request({ method: "bootstrap" }) as Bootstrap).selectedId
    const owner = (await readCatalog(f.config.databaseRoot)).find(item => item.id === selected)!
    const initial = await f.host().request({
      method: "get_conversation_database_path", conversationId: selected,
    }) as { conversationId: string; databasePath: string }
    expect(initial).toEqual({ conversationId: selected, databasePath: join(owner.directory, owner.databaseFile) })

    await writeFile(join(owner.directory, "database_owner.json"), JSON.stringify({ database_file: "active-v2.db" }))
    await f.restart()
    expect(await f.host().request({
      method: "get_conversation_database_path", conversationId: selected,
    })).toEqual({ conversationId: selected, databasePath: join(owner.directory, "active-v2.db") })
    await expect(f.host().request({
      method: "get_conversation_database_path", conversationId: "missing-conversation",
    })).rejects.toMatchObject({ operation: "conversation" })
  } finally { await f.close() }
}, 15000)

test("delete selected conversation removes only its durable directory, updates catalog and survives restart", async () => {
  const f = await fixture()
  try {
    const original = (await f.host().request({ method: "bootstrap" }) as Bootstrap).selectedId
    const second = await f.host().request({ method: "create", repositoryPath: f.workspace }) as { id: string }
    const directory = join(f.config.databaseRoot, basename(f.workspace), original)
    await mkdir(join(directory, "history"))
    await writeFile(join(directory, "history", "row.txt"), "durable history")
    await writeFile(join(f.workspace, "important.txt"), "workspace survives")
    const response = await f.host().request({ method: "delete_conversation", conversationId: original }) as {
      deletedId: string; selectedId: string | null; conversations: { id: string }[]
    }
    expect(response).toMatchObject({ deletedId: original, selectedId: second.id })
    expect(response.conversations.map(item => item.id)).toEqual([second.id])
    expect(await stat(directory).catch(() => null)).toBeNull()
    expect(await readFile(join(f.workspace, "important.txt"), "utf8")).toBe("workspace survives")
    expect(f.events.filter(event => event.type === "catalog").at(-1)).toMatchObject({
      conversations: [{ id: second.id }],
    })
    await expect(f.host().request({ method: "open", conversationId: original, viewId: "stale" }))
      .rejects.toMatchObject({ operation: "conversation" })
    await f.restart()
    expect((await f.host().request({ method: "bootstrap" }) as Bootstrap).selectedId).toBe(second.id)
    expect(await stat(join(f.config.databaseRoot, basename(f.workspace), second.id))).toBeDefined()
  } finally { await f.close() }
}, 15000)

test("deleting the final conversation allows a clean new conversation in the same workspace", async () => {
  const f = await fixture()
  try {
    const original = (await f.host().request({ method: "bootstrap" }) as Bootstrap).selectedId
    const deleted = await f.host().request({ method: "delete_conversation", conversationId: original }) as {
      deletedId: string; selectedId: string | null; conversations: unknown[]
    }
    expect(deleted).toEqual({ deletedId: original, selectedId: null, conversations: [] })
    const fresh = await f.host().request({ method: "create", repositoryPath: f.workspace }) as { id: string }
    expect(fresh.id).not.toBe(original)
    expect((await f.host().request({ method: "bootstrap" }) as Bootstrap).conversations)
      .toMatchObject([{ id: fresh.id }])
    expect((await readdir(join(f.config.databaseRoot, basename(f.workspace))))).toEqual([fresh.id])
  } finally { await f.close() }
}, 15000)

test("delete distinguishes a live native lease from a stale pending marker and rejects unowned directories", async () => {
  const f = await fixture()
  try {
    const id = (await f.host().request({ method: "bootstrap" }) as Bootstrap).selectedId
    const owner = (await readCatalog(f.config.databaseRoot)).find(entry => entry.id === id)!
    const original = JSON.parse(await readFile(owner.repositoryFile, "utf8"))
    const selected = { id: original.repository.access, filesystem_access: original.repository.filesystem_access,
      network_access: original.repository.network_access }
    const lease = await acquireAccess(owner.repositoryFile, owner.repositoryPath, selected, f.config.nativeExecutable)
    try {
      await expect(f.host().request({ method: "delete_conversation", conversationId: id }))
        .rejects.toMatchObject({ operation: "delete_conversation", causes: [{ source: "file_lock", operation: "open" }] })
      expect(await stat(owner.directory)).toBeDefined()
    } finally { await lease.close() }
    await writeFile(owner.repositoryFile, JSON.stringify({
      ...original, repository: { ...original.repository, access: "pending" },
    }))
    // No process holds the native lock: pending is leftover state, not ownership.
    await expect(removeConversation(f.config.databaseRoot, {
      ...owner, directory: f.workspace, repositoryFile: join(f.workspace, "repo.json"),
    }, f.config.nativeExecutable)).rejects.toMatchObject({ operation: "delete_conversation" })
    expect(await stat(owner.directory)).toBeDefined()
    await expect(f.host().request({ method: "delete_conversation", conversationId: id }))
      .resolves.toMatchObject({ deletedId: id })
    expect(await stat(owner.directory).catch(() => null)).toBeNull()
  } finally { await f.close() }
}, 15000)


test("rename persists the display title, updates the catalog and survives restart", async () => {
  const f = await fixture()
  try {
    const id = (await f.host().request({ method: "bootstrap" }) as Bootstrap).selectedId
    const response = await f.host().request({ method: "rename_conversation", conversationId: id,
      title: "  T?n h?i tho?i ?? ??i  " }) as {
      renamedId: string; title: string; conversations: { id: string; title: string }[]
    }
    expect(response).toMatchObject({ renamedId: id, title: "T?n h?i tho?i ?? ??i" })
    expect(response.conversations.find(item => item.id === id)?.title).toBe("T?n h?i tho?i ?? ??i")
    const owner = (await readCatalog(f.config.databaseRoot)).find(item => item.id === id)!
    expect(JSON.parse(await readFile(owner.repositoryFile, "utf8")).title).toBe("T?n h?i tho?i ?? ??i")
    await f.restart()
    expect((await f.host().request({ method: "bootstrap" }) as Bootstrap).conversations)
      .toContainEqual(expect.objectContaining({ id, title: "T?n h?i tho?i ?? ??i" }))
  } finally { await f.close() }
}, 15000)
