import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile, readFile, lstat, realpath, access } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve, relative, isAbsolute, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { spawnSync } from "node:child_process"

const root = fileURLToPath(new URL("../", import.meta.url))
// Discover a containing checkout without requiring Git or Chat Workspace's
// directory layout. A source copy without .git is bounded by the SDK itself.
async function checkoutRoot(source) {
  for (let directory = await realpath(source); ; directory = dirname(directory)) {
    try { await access(resolve(directory, ".git")); return directory }
    catch (cause) { if (cause.code !== "ENOENT") throw cause }
    if (dirname(directory) === directory) return await realpath(source)
  }
}
const repository = await checkoutRoot(root)
const compiler = resolve(root, "node_modules/typescript/bin/tsc")
const npm = process.env.npm_execpath
function run(cwd, program, args) {
  const result = spawnSync(program === "npm" && npm ? process.execPath : program,
    program === "npm" && npm ? [npm, ...args] : args, {
      cwd, encoding: "utf8", windowsHide: true, maxBuffer: 4 * 1024 * 1024,
      shell: process.platform === "win32" && program === "npm" && !npm,
      env: { ...process.env, NODE_PATH: "" },
    })
  assert.ifError(result.error)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  return result.stdout
}

test("real tarball installs offline outside the repository, with public ESM/types/rules only", { timeout: 120000 }, async () => {
  const fixture = await mkdtemp(join(process.env.HH_PARSE_TOKEN_TEST_TMP || tmpdir(), "parse-token-sdk-isolated-"))
  try {
    const rel = relative(repository, await realpath(fixture))
    assert.ok(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel), "Fixture must be outside the repository")
    const metadata = JSON.parse(run(root, "npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", fixture]))[0]
    const packed = metadata.files.map(file => file.path).sort()
    assert.deepEqual(packed, [
      "README.md", "dist/parse_token.contract.d.ts", "dist/parse_token.contract.js",
      "dist/parse_token.public.d.ts", "dist/parse_token.public.js", "dist/token.json", "package.json",
    ])
    await writeFile(resolve(fixture, "package.json"), JSON.stringify({
      name: "independent-parse-token-consumer", private: true, type: "module",
      dependencies: { "@hh/parse-token": "file:./" + metadata.filename },
    }))
    // Test fixture only: no registry access, runtime dependencies, scripts or repo installs.
    run(fixture, "npm", ["install", "--offline", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"])
    const installed = resolve(fixture, "node_modules/@hh/parse-token")
    assert.equal((await lstat(installed)).isSymbolicLink(), false)
    assert.equal(await realpath(installed), resolve(await realpath(fixture), "node_modules/@hh/parse-token"))
    for (const privatePath of ["src", "tests", "scripts", "node_modules", "TokenDelta.lean"])
      await assert.rejects(access(resolve(installed, privatePath)), { code: "ENOENT" })
    const lock = JSON.parse(await readFile(resolve(fixture, "package-lock.json"), "utf8"))
    assert.deepEqual(Object.keys(lock.packages).sort(), ["", "node_modules/@hh/parse-token"])
    await writeFile(resolve(fixture, "consumer.mjs"), `
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { createTokenDeltaParser } from "@hh/parse-token"
const rules = new URL(import.meta.resolve("@hh/parse-token/token.json"))
assert.ok(rules.pathname.endsWith("/node_modules/@hh/parse-token/dist/token.json"))
const document = JSON.parse(await readFile(rules, "utf8"))
const parser = createTokenDeltaParser(document)
assert.deepEqual(parser.parse("openai", "responses", {
  type: "response.output_text.delta", output_index: 7, delta: "  chào 🙂\\n",
}), [{ channel: "content", text: "  chào 🙂\\n", scope: "7" }])
assert.deepEqual(parser.parse("openai", "responses", { type: "response.completed" }), [])
assert.throws(() => parser.parse("unknown", "responses", {}), error => {
  assert.deepEqual(Object.keys(error).sort(), ["causes", "data", "message", "operation", "source", "type"])
  assert.equal(error.source, "parse_token")
  assert.equal(error.operation, "parse_delta")
  assert.equal(error.type, "validation_error")
  assert.deepEqual(error.data, [{ vendor: "unknown", endpoint: "responses" }])
  assert.deepEqual(error.causes, [])
  return true
})
assert.throws(() => createTokenDeltaParser({ version: 2 }), error => error.operation === "compile_rules")
console.log("standalone-parse-token-ok")
`)
    assert.match(run(fixture, process.execPath, ["consumer.mjs"]), /standalone-parse-token-ok/)
    await writeFile(resolve(fixture, "consumer.mts"), `
import { createTokenDeltaParser, type TokenChannel, type TokenDelta, type ParseTokenError } from "@hh/parse-token"
const parser = createTokenDeltaParser({})
const channel: TokenChannel = "reasoning"
const deltas: TokenDelta[] = parser.parse("openai", "responses", {})
const error: ParseTokenError = { source: "parse_token", operation: "parse_delta", type: "protocol_error", message: "invalid", data: [], causes: [] }
void [channel, deltas, error]
// @ts-expect-error Tools are not a text channel.
const wrongChannel: TokenChannel = "tools"
// @ts-expect-error Text must remain a string.
const wrongText: TokenDelta = { channel: "content", text: 1, scope: "0" }
`)
    await writeFile(resolve(fixture, "tsconfig.json"), JSON.stringify({
      compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true, types: [], noEmit: true },
      include: ["consumer.mts"],
    }))
    // Use the SDK's declared dev toolchain, not ambient consumer/repository types.
    run(fixture, process.execPath, [compiler, "-p", "tsconfig.json"])
  } finally {
    await rm(fixture, { recursive: true, force: true })
  }
})
