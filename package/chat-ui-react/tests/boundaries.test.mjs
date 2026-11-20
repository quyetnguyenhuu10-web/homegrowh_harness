import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, readdirSync, existsSync } from "node:fs"
import { resolve, dirname, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { parse } from "@babel/parser"

const root = fileURLToPath(new URL("..", import.meta.url))
const manifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"))
const allowed = new Set([...Object.keys(manifest.dependencies), ...Object.keys(manifest.peerDependencies)])
function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = resolve(dir, entry.name)
    return entry.isDirectory() ? files(file) : [file]
  })
}
function imports(node, found = []) {
  if (!node || typeof node !== "object") return found
  if (["ImportDeclaration", "ExportNamedDeclaration", "ExportAllDeclaration"].includes(node.type)
    && node.source) found.push(node.source.value)
  if (node.type === "ImportExpression" && node.source.type === "StringLiteral") found.push(node.source.value)
  if (node.type === "CallExpression" && node.callee.type === "Import"
    && node.arguments[0]?.type === "StringLiteral") found.push(node.arguments[0].value)
  if (node.type === "TSImportType" && node.argument?.type === "StringLiteral") found.push(node.argument.value)
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) for (const child of value) imports(child, found)
    else if (value && typeof value === "object") imports(value, found)
  }
  return found
}
test("SDK source is closed over its own files and declared public dependencies", () => {
  for (const file of files(resolve(root, "src"))) {
    assert.ok(!/\.(js|jsx|mjs|cjs)$/.test(file), file)
    if (!/\.tsx?$/.test(file)) continue
    const text = readFileSync(file, "utf8")
    assert.doesNotMatch(text, /window\.desktop(?:Native)?\b|ui\/send_owner|plugins\/chat-workspace/)
    const ast = parse(text, { sourceType: "module", plugins: ["typescript", "jsx"] })
    for (const spec of imports(ast)) {
      if (spec.startsWith(".")) {
        const local = relative(resolve(root, "src"), resolve(dirname(file), spec))
        assert.ok(!local.startsWith(".."), `${file}: ${spec}`)
      } else {
        const owner = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0]
        assert.ok(allowed.has(owner), `${file}: undeclared dependency ${spec}`)
        assert.doesNotMatch(spec, /\/(?:src|dist)\/.*\.(?:ts|tsx)$/)
      }
    }
  }
})
test("all public entries ship ESM/types/assets; React is only a peer", () => {
  assert.equal(manifest.dependencies.react, undefined)
  assert.equal(manifest.dependencies["react-dom"], undefined)
  assert.ok(Object.keys(manifest.dependencies).every(name => !name.startsWith("@hh/")))
  assert.ok(Object.values(manifest.dependencies).every(value => !value.startsWith("file:")))
  for (const target of Object.values(manifest.exports)) {
    for (const value of typeof target === "string" ? [target] : Object.values(target)) {
      assert.ok(value.startsWith("./dist/"), value)
      assert.ok(existsSync(resolve(root, value)), value)
    }
  }
  assert.ok(existsSync(resolve(root, "dist/i18n/vi.json")))
  assert.ok(existsSync(resolve(root, "dist/i18n/en.json")))
})
