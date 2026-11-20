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

test("real tarball projects and reduces tool events offline outside the repository", { timeout: 120000 }, async () => {
  const fixture = await mkdtemp(join(process.env.HH_TOOL_STATUS_TEST_TMP || tmpdir(), "tool-status-sdk-isolated-"))
  try {
    const rel = relative(repository, await realpath(fixture))
    assert.ok(rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel), "Fixture must be outside the repository")
    const metadata = JSON.parse(run(root, "npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", fixture]))[0]
    // The isolated SDK now publishes declaration-only source contracts as
    // .d.ts plus their empty ESM counterparts. Keeping those in the packed
    // module is necessary for consumers to resolve the Public declaration
    // graph without consulting the repository or hidden source files.
    assert.deepEqual(metadata.files.map(file => file.path).sort(), [
      "README.md", "dist/json_failure.contract.d.ts", "dist/json_failure.contract.js",
      "dist/json_failure.d.ts", "dist/json_failure.js",
      "dist/retry.contract.d.ts", "dist/retry.contract.js",
      "dist/tool_status.contract.d.ts", "dist/tool_status.contract.js",
      "dist/tool_status.json", "dist/tool_status.public.d.ts", "dist/tool_status.public.js",
      "package.json",
    ])
    await writeFile(resolve(fixture, "package.json"), JSON.stringify({
      name: "independent-tool-status-consumer", private: true, type: "module",
      dependencies: { "@hh/tool-status": "file:./" + metadata.filename },
    }))
    run(fixture, "npm", ["install", "--offline", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"])
    const installed = resolve(fixture, "node_modules/@hh/tool-status")
    assert.equal((await lstat(installed)).isSymbolicLink(), false)
    assert.equal(await realpath(installed), resolve(await realpath(fixture), "node_modules/@hh/tool-status"))
    for (const privatePath of ["src", "tests", "scripts", "node_modules", "Reference.lean", "Proofs.lean", "tool_status.json"])
      await assert.rejects(access(resolve(installed, privatePath)), { code: "ENOENT" })
    const lock = JSON.parse(await readFile(resolve(fixture, "package-lock.json"), "utf8"))
    assert.deepEqual(Object.keys(lock.packages).sort(), ["", "node_modules/@hh/tool-status"])
    await writeFile(resolve(fixture, "consumer.mjs"), [
      'import assert from "node:assert/strict"',
      'import { readFile } from "node:fs/promises"',
      'import { createToolStatusParser, stepLifecycle, uint64, getAt, object } from "@hh/tool-status"',
      'const rules = new URL(import.meta.resolve("@hh/tool-status/tool_status.json"))',
      'assert.ok(rules.pathname.endsWith("/node_modules/@hh/tool-status/dist/tool_status.json"))',
      'const parser = createToolStatusParser(JSON.parse(await readFile(rules, "utf8")))',
      'assert.equal(uint64("18446744073709551615"), "18446744073709551615")',
      'assert.equal(object({}), true)',
      'assert.equal(getAt({ data: ["ok"] }, ["data", 0]), "ok")',
      'const event = { source: "sessions_v2", type: "tool_snapshot", data: { turn_id: 1, tool_index: 0, ready: true, tool_call: { id: "read", function: { name: "read", arguments: JSON.stringify({ reads: [{ filePath: "a.ts" }] }) } } } }',
      'const snapshot = parser.parse(event)',
      'assert.equal(snapshot.kind, "snapshot")',
      'assert.equal(parser.project(snapshot.name, snapshot.arguments).renderer, "read")',
      'const result = parser.parse({ source: "sessions_v2", type: "tool_result", data: { call_id: "read", result: { tool_call_id: "read", content: JSON.stringify({ results: [{ ok: true, value: { output: "hello" }, error: null }] }) } } })',
      'assert.equal(parser.project(snapshot.name, snapshot.arguments, result.result).payload.output, "hello")',
      'assert.equal(parser.hasTool("unknown"), false)',
      'assert.throws(() => parser.project("unknown", {}), error => error.type === "protocol_error")',
      'const row = { conversationId: "a", turnId: "1", callId: "run", kind: "terminal_command", phase: "running", native: null, delivered: [] }',
      'const native = { conversationId: "a", terminalId: "term" }',
      'const bound = stepLifecycle(row, { kind: "result", conversationId: "a", turnId: "1", callId: "run", native })',
      'assert.equal(bound.phase, "running")',
      'assert.equal(stepLifecycle(bound, { kind: "delivered", native }).phase, "completed")',
      'const original = { source: "os", operation: "open", type: "system_error", message: "denied", data: [5], causes: [] }',
      'assert.throws(() => createToolStatusParser({ toJSON() { throw original } }), error => error.causes[0] === original)',
      'console.log("standalone-tool-status-ok")',
    ].join("\n"))
    assert.match(run(fixture, process.execPath, ["consumer.mjs"]), /standalone-tool-status-ok/)
    await writeFile(resolve(fixture, "consumer.mts"), [
      'import { createToolStatusParser, stepLifecycle, type Projection, type LifecycleRow, type ToolFailure, type ToolSnapshot } from "@hh/tool-status"',
      'const parser = createToolStatusParser({})',
      'const projection: Projection = parser.project("read", {})',
      'const row: LifecycleRow = { conversationId: "a", turnId: "1", callId: "read", kind: "ordinary", phase: "running", native: null, delivered: [] }',
      'const next: LifecycleRow = stepLifecycle(row, { kind: "creation_failed", conversationId: "a", turnId: "1", callId: "read" })',
      'const error: ToolFailure = { source: "tool", operation: "read", type: "protocol_error", message: "invalid", data: [], causes: [] }',
      'void [projection, next, error]',
      '// @ts-expect-error A draft is not a ready snapshot.',
      'const draft: ToolSnapshot = { kind: "snapshot", turnId: "1", toolIndex: "0", callId: "read", name: "read", arguments: {}, ready: false }',
      '// @ts-expect-error A renderer lifecycle is not a row phase.',
      'const invalid: Projection = { renderer: "read", lifecycle: "completed", payload: {} }',
    ].join("\n"))
    await writeFile(resolve(fixture, "tsconfig.json"), JSON.stringify({
      compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true, types: [], noEmit: true },
      include: ["consumer.mts"],
    }))
    run(fixture, process.execPath, [compiler, "-p", "tsconfig.json"])
  } finally { await rm(fixture, { recursive: true, force: true }) }
})
