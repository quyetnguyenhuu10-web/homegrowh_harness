import test, { after } from "node:test"
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
// Bun executes the authored TS directly. Node's --test needs an ESM bundle:
// Node 24 intentionally does not strip TypeScript beneath node_modules.
let permissionModule
if (process.versions.bun) {
  permissionModule = await import("../src/backend/repository.permissions.ts")
} else {
  const require = createRequire(resolve(repository, "host/desktop/package.json"))
  const { build } = require("esbuild")
  const directory = await mkdtemp(join(tmpdir(), "hh-native-lock-smoke-bundle-"))
  after(async () => { await rm(directory, { recursive: true, force: true }) })
  const outfile = join(directory, "permissions.mjs")
  await build({
    entryPoints: [resolve(repository, "package/chat-workspace/src/backend/repository.permissions.ts")],
    outfile, bundle: true, platform: "node", format: "esm", target: "node24", logLevel: "silent",
    nodePaths: [resolve(repository, "package/chat-workspace/node_modules")],
    alias: {
      "@hh/error-contract": resolve(repository, "package/error_contract/error.mjs"),
      "@hh/desktop-protocol": resolve(repository, "package/desktop_protocol/src/protocol.public.ts"),
    },
  })
  permissionModule = await import(pathToFileURL(outfile).href)
}
const { lockFile, readLockedFile } = permissionModule.createWorkspacePermissionOwner()

const filename = `homegrowth_harness${process.platform === "win32" ? ".exe" : ""}`
const bin = process.env.HH_FILE_LOCK_SMOKE_BIN
  ? resolve(process.env.HH_FILE_LOCK_SMOKE_BIN)
  : resolve(repository, "executable")

test("native file locks accept only an explicitly selected executable", async t => {
  const executable = resolve(bin, filename)
  if (!existsSync(executable)) {
    t.skip(`Native executable not built: ${executable}`)
    return
  }
  const directory = await mkdtemp(join(tmpdir(), "hh-native-file-lock-"))
  try {
    const path = join(directory, "repo.json")
    const payload = JSON.stringify({ conversation_id: "test", repository: { path: directory } })
    await writeFile(path, payload)
    assert.equal(lockFile.length, 2)
    assert.equal(readLockedFile.length, 2)
    assert.equal(await readLockedFile(path, executable), payload)
    await assert.rejects(readLockedFile(path, join(directory, "missing-native.exe")),
      failure => failure?.source === "desktop_file_lock" && failure?.operation === "spawn")
    assert.equal(await readFile(path, "utf8"), payload)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
