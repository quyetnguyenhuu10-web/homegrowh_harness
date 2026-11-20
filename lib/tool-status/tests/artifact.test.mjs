import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { createToolStatusParser, stepLifecycle, uint64, getAt, object } from "@hh/tool-status"

const require = createRequire(import.meta.url)
test("public self-reference exposes built ESM, Node 24 require compatibility and the rules resource", () => {
  const url = new URL(import.meta.resolve("@hh/tool-status/tool_status.json"))
  assert.ok(url.pathname.endsWith("/dist/tool_status.json"))
  const parser = createToolStatusParser(JSON.parse(readFileSync(url, "utf8")))
  assert.equal(parser.project("read", { reads: [{ filePath: "artifact.ts" }] }).renderer, "read")
  const cjs = require("@hh/tool-status")
  assert.equal(cjs.createToolStatusParser, createToolStatusParser)
  assert.equal(cjs.stepLifecycle, stepLifecycle)
  assert.equal(cjs.uint64, uint64)
  assert.equal(cjs.getAt, getAt)
  assert.equal(cjs.object, object)
})
test("source and internal error-capture modules are not public package entry points", () => {
  for (const path of ["src/tool_status.public.ts", "dist/json_failure.js", "package.json"])
    assert.throws(() => require.resolve(`@hh/tool-status/${path}`), { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" })
})
