import { test } from "node:test"
import assert from "node:assert/strict"
import { readFile, readdir, stat } from "node:fs/promises"
import { resolve, relative, isAbsolute, sep } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))
const manifest = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"))

test("SDK has no runtime/workspace dependencies or installation side effects", () => {
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies"])
    assert.deepEqual(manifest[field] ?? {}, {}, field)
  for (const value of Object.values(manifest.devDependencies ?? {}))
    assert.ok(!/^(?:file:|link:|workspace:)/.test(value), value)
  for (const script of ["preinstall", "install", "postinstall", "prepare", "prepack"])
    assert.equal(manifest.scripts[script], undefined, script)
  assert.deepEqual(manifest.files, ["dist"])
})

test("runtime source stays TypeScript-only and imports only within its own source boundary", async () => {
  const source = resolve(root, "src")
  for (const entry of await readdir(source, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    const path = resolve(entry.parentPath, entry.name)
    assert.ok(!/\.(?:js|jsx|mjs|cjs)$/.test(path), path)
    if (!path.endsWith(".ts")) continue
    const text = await readFile(path, "utf8")
    for (const match of text.matchAll(/\b(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)["']([^"']+)["']/g)) {
      assert.ok(match[1].startsWith("."), `Non-local runtime import: ${match[1]}`)
      const target = relative(source, resolve(entry.parentPath, match[1]))
      assert.ok(target !== ".." && !target.startsWith(`..${sep}`) && !isAbsolute(target), match[1])
    }
  }
})

test("all public exports are built artifacts and packaged rules equal the reference input byte-for-byte", async () => {
  const targets = value => typeof value === "string" ? [value] : Object.values(value).flatMap(targets)
  for (const target of targets(manifest.exports)) {
    assert.ok(target.startsWith("./dist/"), target)
    assert.ok((await stat(resolve(root, target))).isFile(), target)
  }
  assert.equal(manifest.main, manifest.exports["."].import)
  assert.equal(manifest.types, manifest.exports["."].types)
  assert.equal(manifest.exports["./token.json"], "./dist/token.json")
  assert.deepEqual(await readFile(resolve(root, "src/token.json")), await readFile(resolve(root, "dist/token.json")))
  const config = JSON.parse(await readFile(resolve(root, "tsconfig.json"), "utf8"))
  assert.deepEqual(config.compilerOptions.types, [])
})
