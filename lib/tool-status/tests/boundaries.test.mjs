import { test } from "node:test"
import assert from "node:assert/strict"
import { readFile, readdir, stat } from "node:fs/promises"
import { resolve, relative, isAbsolute, sep } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../", import.meta.url))
const manifest = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"))
// Match actual import/export statements, not the DSL's string key "from".
const importsFrom = text => [
  ...text.matchAll(/^\s*(?:import|export)\s+(?:[^"'`;]*?\bfrom\s*)?["']([^"'\r\n]+)["']/gm),
  ...text.matchAll(/\b(?:import|require)\s*\(\s*["']([^"'\r\n]+)["']/g),
].map(match => match[1])

test("import extraction rejects external/static/side-effect/dynamic imports without reading DSL keys as code", () => {
  assert.deepEqual(importsFrom('const forms = ["literal", "from"].filter(x => x)\nexport const sources = new Set(["from"])'), [])
  assert.deepEqual(importsFrom('import { foo } from "external"\nimport "side-effect"\nexport { bar } from "../outside.js"\nconst lazy = import("dynamic"); const other = require("required")'),
    ["external", "side-effect", "../outside.js", "dynamic", "required"])
  assert.deepEqual(importsFrom('import type {\n  Failure\n} from "./json_failure.js"'), ["./json_failure.js"])
})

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
    for (const specifier of importsFrom(text)) {
      assert.ok(specifier.startsWith("."), `Non-local runtime import: ${specifier}`)
      const target = relative(source, resolve(entry.parentPath, specifier))
      assert.ok(target !== ".." && !target.startsWith(`..${sep}`) && !isAbsolute(target), specifier)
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
  assert.equal(manifest.exports["./tool_status.json"], "./dist/tool_status.json")
  assert.deepEqual(await readFile(resolve(root, "tool_status.json")), await readFile(resolve(root, "dist/tool_status.json")))
  const config = JSON.parse(await readFile(resolve(root, "tsconfig.json"), "utf8"))
  assert.deepEqual(config.compilerOptions.types, [])
})
