import assert from "node:assert/strict"
import { test } from "node:test"
import { spawnSync } from "node:child_process"
import { createRequire } from "node:module"
import { mkdtemp, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

/** Compile the real production worker under Node 24 with esbuild. */
test("TypeScript database worker builds to standalone JavaScript and answers in Node", {
  timeout: 20_000,
}, async () => {
  const repository = fileURLToPath(new URL("../../..", import.meta.url))
  const require = createRequire(resolve(repository, "host/desktop/package.json"))
  const { build } = require("esbuild") as typeof import("esbuild")
  const directory = await mkdtemp(join(tmpdir(), "hh-ts-db-worker-"))
  try {
    const compiled = await build({
      entryPoints: [resolve(repository, "backend/src/database_service.worker.public.ts")],
      outfile: "worker.mjs", write: false, bundle: true,
      platform: "node", format: "esm", target: "node24",
      alias: {
        "@hh/error-contract": resolve(repository, "package/error_contract/error.mjs"),
        "@hh/conversation-store": resolve(repository, "lib/conversation-store/src/index.ts"),
      },
      nodePaths: [
        resolve(repository, "host/desktop/node_modules"),
        resolve(repository, "backend/node_modules"),
      ],
    })
    assert.equal(compiled.errors.length, 0)
    assert.equal(compiled.outputFiles?.length, 1)
    await writeFile(join(directory, "worker.mjs"), compiled.outputFiles![0]!.text)
    await writeFile(join(directory, "probe.mjs"), [
      'import { Worker } from "node:worker_threads";',
      'import assert from "node:assert/strict";',
      'const worker = new Worker(new URL("./worker.mjs", import.meta.url));',
      "try {",
      "  const reply = new Promise((resolve, reject) => {",
      '    worker.once("message", resolve); worker.once("error", reject);',
      "  });",
      '  worker.postMessage({id: 7, operation: "unsupported_test_operation", input: {}});',
      "  const result = await reply;",
      "  assert.equal(result.id, 7);",
      "  assert.equal(result.result.value, null);",
      "  const error = result.result.error;",
      '  for (const key of ["source", "operation", "type", "message"]) assert.equal(typeof error[key], "string");',
      "  assert(Array.isArray(error.data)); assert(Array.isArray(error.causes));",
      '  console.log("NODE_TS_DATABASE_WORKER_OK");',
      "} finally { await worker.terminate(); }",
    ].join("\n"))
    const result = spawnSync(process.execPath, [join(directory, "probe.mjs")], {
      encoding: "utf8", timeout: 15_000,
    })
    assert.equal(result.error, undefined, String(result.error ?? result.stderr))
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /NODE_TS_DATABASE_WORKER_OK/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
