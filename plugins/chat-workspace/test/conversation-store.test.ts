import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { openRemoteStore } from "./store-service.fixture.js"
import { createConversationStore, STORE_OPERATIONS } from "../../../lib/conversation-store/dist/index.js"

const root = resolve(import.meta.dir, "../../..")

test("direct Store survives serialized transport with exact bigint/error contracts", async () => {
  const remote = await openRemoteStore()
  const directory = await mkdtemp(join(tmpdir(), "hh-store-rpc-"))
  try {
    const event = { kind: "event", sequence: 1n, timestamp_ms: 1n,
      level: 2, source: "provider", type: "finished", references: [], data: {} }
    const appended = await remote.database.invoke(STORE_OPERATIONS.append, { directory, file: "conversation.db", event })
    expect(appended.error).toBeNull()
    const read = await remote.database.invoke("read_all", { directory, file: "conversation.db" })
    expect(read).toMatchObject({ error: null, value: [{ ...event, row_position: 1n }] })
    const bad = await remote.database.invoke("read_all", { directory: "" })
    expect(bad.value).toBeNull()
    expect(bad.error).toMatchObject({ source: "database", causes: [] })
    expect(remote.frames.every(bytes => bytes < 16 * 1024 * 1024)).toBe(true)
  } finally {
    await remote.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("direct Store is available without Plugin Loader, manifest or private Database fallback", async () => {
  const store = createConversationStore()
  expect((await store.invoke(STORE_OPERATIONS.getError)).value).toEqual([])
  expect(existsSync(join(root, "lib/conversation-store/plugin.json"))).toBe(false)
  expect(existsSync(join(root, "plugins/chat-workspace/private/database"))).toBe(false)
  expect(existsSync(join(root, "plugins/chat-workspace/desktop/backend/private_database.ts"))).toBe(false)
})

test("Desktop and CLI source cannot import Store implementation or private Database paths", async () => {
  const scan = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = join(directory, entry.name)
      if (entry.isDirectory()) await scan(file)
      else if (/\.tsx?$/.test(entry.name)) {
        const source = await readFile(file, "utf8")
        expect(source).not.toMatch(/private[\\/]database|conversation-store\/src\/|conversation-store\/dist\/(?!index\.js)/)
      }
    }
  }
  await scan(join(root, "package/chat-workspace/src/backend"))
  await scan(join(root, "plugins/chat-workspace/cli/runtime/src"))
  const worker = await readFile(join(root, "plugins/chat-workspace/cli/runtime/src/lib/database-worker.ts"), "utf8")
  expect(worker).not.toContain("privateChatRegistry")
})
