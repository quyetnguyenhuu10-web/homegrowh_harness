import { expect, test } from "bun:test"
import { readdir, readFile } from "node:fs/promises"
import { dirname, join, relative, resolve } from "node:path"

const sourceRoot = resolve(import.meta.dir, "../src")

async function imports(path: string): Promise<string[]> {
  const source = await readFile(path, "utf8")
  return [...source.matchAll(/\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["'](\.[^"']+)["']/g)]
    .map(match => match[1])
}

test("tool rendering leaves never call another rendering leaf or Public orchestrator", async () => {
  const root = join(sourceRoot, "tools")
  const violations: string[] = []
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === "_shared") continue
    const folder = join(root, entry.name)
    const leaves = (await readdir(folder)).filter(name => /^render_[\w-]+\.tsx$/.test(name))
    for (const file of leaves) {
      const path = join(folder, file)
      for (const dependency of await imports(path)) {
        const target = resolve(dirname(path), dependency)
        if (dependency.includes(".shared_leaf.") || /\/types\.js$/.test(dependency)
          || /\/error\.js$/.test(dependency) || /\/tool_renderer\.types\.js$/.test(dependency)) continue
        violations.push(`${relative(sourceRoot, path)} imports ${relative(sourceRoot, target)}`)
      }
    }
  }
  expect(violations).toEqual([])
})

test("Hub validation and mutation leaves import only public data contracts", async () => {
  const root = join(sourceRoot, "host_cli_hub")
  const violations: string[] = []
  for (const file of await readdir(root)) {
    if (!file.endsWith(".ts")) continue
    const path = join(root, file)
    for (const dependency of await imports(path)) {
      if (dependency.endsWith(".types.js") || dependency.endsWith("/types.js")) continue
      violations.push(`${file} -> ${dependency}`)
    }
  }
  expect(violations).toEqual([])
})

test("ANSI shared primitives are independent of all other TUI implementation files", async () => {
  const folder = join(sourceRoot, "tools/_shared")
  const violations: string[] = []
  for (const file of (await readdir(folder)).filter(name => name.endsWith(".shared_leaf.ts"))) {
    for (const dependency of await imports(join(folder, file))) violations.push(`${file} -> ${dependency}`)
  }
  expect(violations).toEqual([])
})
