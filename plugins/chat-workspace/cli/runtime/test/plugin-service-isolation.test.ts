import { expect, test } from "bun:test"
import { readFile, readdir } from "node:fs/promises"
import { join, resolve } from "node:path"

async function sourceFiles(path: string): Promise<string[]> {
  const files: string[] = []
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const target = join(path, entry.name)
    if (entry.isDirectory()) files.push(...await sourceFiles(target))
    else if (entry.isFile() && /\.(?:ts|tsx)$/.test(entry.name)) files.push(target)
  }
  return files
}

test("CLI consumers never import Loader or load plugin manifests, without private adapter exemptions", async () => {
  const root = resolve(import.meta.dir, "../src")
  const violations: string[] = []
  for (const path of await sourceFiles(root)) {
    const code = await readFile(path, "utf8")
    if (/(?:@hh\/plugin(?:["']|\s)|package\/plugin\/src\/(?:loader|index)|plugins\/[\w-]+\/plugin\.json)/i.test(code)) {
      violations.push(path)
    }
  }
  expect(violations).toEqual([])
})

test("CLI composes direct Store and Session library facades with named inputs", async () => {
  const root = resolve(import.meta.dir, "../src")
  const consumers = [
    "lib/model-api.ts", "lib/session-config-api.ts", "lib/database-worker.ts",
    "package/host_chat.public.ts",
  ]
  for (const file of consumers) {
    const source = await readFile(join(root, file), "utf8")
    expect(source).not.toMatch(/\.call\(/)
    expect(source).not.toMatch(/\.apis\.find\(/)
    expect(source).toContain(".invoke(")
    expect(source).not.toMatch(/plugin-hub-client|createRemotePluginRegistry|startPluginHubService|\.resolve\(\s*["'](?:database\.events|session\.)/)
  }
  const database = await readFile(join(root, "lib/database-worker.ts"), "utf8")
  const model = await readFile(join(root, "lib/model-api.ts"), "utf8")
  const config = await readFile(join(root, "lib/session-config-api.ts"), "utf8")
  const session = await readFile(join(root, "package/host_chat.public.ts"), "utf8")
  // Runtime entry now lives with the actual Host CLI service owner.
  const startup = await readFile(join(root, "package/host_chat.public.ts"), "utf8")
  expect(database).toContain("createConversationStore")
  expect(database).toContain("await database.invoke(")
  // The actual Host Public root owns the worker constructor and composes
  // the single canonical Store/Hub implementation on its own worker entry.
  expect(startup).toContain('from "@hh/conversation-store"')
  expect(startup).toContain('from "@hh/message-hub/channel"')
  expect(startup).toContain("await runDatabaseWorker(")
  expect(startup).toContain("new Worker(new URL(import.meta.url)")
  expect(startup).toContain('process.env.HH_HOST_DATABASE_WORKER === "1"')
  expect(database).not.toContain('from "@hh/conversation-store"')
  expect(database).not.toContain('from "@hh/message-hub/channel"')
  expect(model).toContain("sessionModel")
  expect(config).toContain("sessionRuntime")
  expect(session).toContain("sessionRuntime")
  expect(startup).not.toContain("startPluginHubService(")
  expect(startup).not.toContain("createRemotePluginRegistry(")
})
