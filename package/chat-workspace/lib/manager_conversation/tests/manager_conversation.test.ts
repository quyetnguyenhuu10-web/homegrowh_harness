import { afterEach, expect, test } from "bun:test"
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { addRepo } from "../../../src/backend/legacy_manager.public.js"

const temporary: string[] = []

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "hh-manager-conversation-"))
  temporary.push(directory)
  const workspace = join(directory, "workspaces", "repo-a")
  const storage = join(directory, "database")
  await mkdir(workspace, { recursive: true })
  return { workspace, storage }
}

afterEach(async () => {
  for (const directory of temporary.splice(0)) await rm(directory, { recursive: true, force: true })
})

test("initializes a new repository and first conversation with CLI V2 repo.json schema", async () => {
  const { workspace, storage } = await fixture()
  const created = await addRepo(workspace, "new", storage)
  expect(created.repo).toBe("repo-a")
  expect(created.created_repo).toBe(true)
  expect(created.conversation_id).toMatch(/^[a-f0-9-]{36}$/)
  expect(created.conversation_db_path).toBe(join(storage, "repo-a", created.conversation_id))
  expect(created.repo_json_path).toBe(join(created.conversation_db_path, "repo.json"))
  expect(created.terminal_logs_path).toBe(join(created.conversation_db_path, "terminal_logs"))
  expect(JSON.parse(await readFile(created.repo_json_path, "utf8"))).toEqual({
    conversation_id: created.conversation_id,
    database_file: "conversation.db",
    repository: { path: workspace, access: "none", filesystem_access: "read_write", network_access: "none" },
  })
  expect((await stat(created.terminal_logs_path)).isDirectory()).toBe(true)
  expect(await readdir(created.conversation_db_path)).toEqual(["repo.json", "terminal_logs"])
})

test("adding a conversation to an existing repo preserves previous conversations", async () => {
  const { workspace, storage } = await fixture()
  const original = await addRepo(workspace, "chat-1", storage)
  const previous = await readFile(original.repo_json_path, "utf8")
  const created = await addRepo(workspace, "chat-2", storage)
  expect(created.created_repo).toBe(false)
  expect(created.conversation_id).toBe("chat-2")
  expect(await readFile(original.repo_json_path, "utf8")).toBe(previous)
  expect((await stat(created.terminal_logs_path)).isDirectory()).toBe(true)
  expect(await readdir(join(storage, "repo-a"))).toEqual(["chat-1", "chat-2"])
})

test("an existing conversation ID is never overwritten", async () => {
  const { workspace, storage } = await fixture()
  const first = await addRepo(workspace, "chat-1", storage)
  const previous = await readFile(first.repo_json_path, "utf8")
  await expect(addRepo(workspace, "chat-1", storage)).rejects.toMatchObject({
    source: "desktop_manager_conversation", operation: "add_repo", type: "state_error",
    causes: [expect.objectContaining({ data: expect.arrayContaining([
      expect.objectContaining({ code: "EEXIST", syscall: expect.any(String) }),
    ]) })],
  })
  expect(await readFile(first.repo_json_path, "utf8")).toBe(previous)
})

test("same repo basename cannot merge two distinct workspace roots", async () => {
  const { workspace, storage } = await fixture()
  await addRepo(workspace, "chat-1", storage)
  const different = join(workspace, "nested", "repo-a")
  await mkdir(different, { recursive: true })
  await expect(addRepo(different, "chat-2", storage)).rejects.toMatchObject({
    type: "state_error", operation: "add_repo",
  })
  expect(await readdir(join(storage, "repo-a"))).toEqual(["chat-1"])
})

test("unsafe ID and corrupt existing repo.json fail without creating conversations", async () => {
  const { workspace, storage } = await fixture()
  await expect(addRepo(workspace, "../outside", storage)).rejects.toMatchObject({ type: "validation_error" })
  const first = await addRepo(workspace, "chat-1", storage)
  await writeFile(first.repo_json_path, "{bad JSON")
  await expect(addRepo(workspace, "chat-2", storage)).rejects.toMatchObject({ type: "state_error" })
  expect(await readdir(join(storage, "repo-a"))).toEqual(["chat-1"])
})

test("concurrent creation of the same ID admits exactly one owner", async () => {
  const { workspace, storage } = await fixture()
  const settled = await Promise.allSettled([
    addRepo(workspace, "unique-id", storage), addRepo(workspace, "unique-id", storage),
  ])
  expect(settled.filter(value => value.status === "fulfilled")).toHaveLength(1)
  expect(settled.filter(value => value.status === "rejected")).toHaveLength(1)
  const folder = join(storage, "repo-a", "unique-id")
  const saved = JSON.parse(await readFile(join(folder, "repo.json"), "utf8"))
  expect(saved.conversation_id).toBe("unique-id")
  expect((await stat(join(folder, "terminal_logs"))).isDirectory()).toBe(true)
})

test("addRepo with vendorExtensionId persists chat_vendor.extension_id in repo.json", async () => {
  const { workspace, storage } = await fixture()
  const created = await addRepo(workspace, "chat-1", storage, "chat-vendor-1")
  
  const saved = JSON.parse(await readFile(created.repo_json_path, "utf8"))
  expect(saved.conversation_id).toBe(created.conversation_id)
  expect(saved.chat_vendor?.extension_id).toBe("chat-vendor-1")
})

test("addRepo without vendorExtensionId omits chat_vendor from repo.json", async () => {
  const { workspace, storage } = await fixture()
  const created = await addRepo(workspace, "chat-2", storage)
  
  const saved = JSON.parse(await readFile(created.repo_json_path, "utf8"))
  expect(saved.conversation_id).toBe(created.conversation_id)
  expect(saved.chat_vendor).toBeUndefined()
})
