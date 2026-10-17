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

test("Host CLI V2 resolves capabilities without importing Loader or knowing plugin manifests", async () => {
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

test("Host Plugin consumers use named invoke inputs and do not use positional call or API lookup", async () => {
  const root = resolve(import.meta.dir, "../src")
  const consumers = [
    "lib/model-api.ts", "lib/session-config-api.ts", "lib/database-worker.ts",
    "package/session-runner-local.ts",
  ]
  for (const file of consumers) {
    const source = await readFile(join(root, file), "utf8")
    expect(source).not.toMatch(/\.call\(/)
    expect(source).not.toMatch(/\.apis\.find\(/)
    expect(source).toContain(".invoke(")
  }
})
