import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
const readManifest = path => JSON.parse(readFileSync(resolve(repository, path), "utf8"))

test("Root and Chat are distinct dispatcher dependencies and neither can reference the retired combined implementation", () => {
  const result = spawnSync(process.execPath,
    [resolve(repository, "scripts/verification/check-dispatcher-boundaries.mjs")],
    { cwd: repository, encoding: "utf8", timeout: 30000 })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /Root persistence and Chat presentation are separate/)
  const root = readManifest("backend/package.json").dependencies
  const chat = readManifest("package/chat-workspace/package.json").dependencies
  assert.ok(root["@hh/root-session-persistence"])
  assert.equal(root["@hh/tool-presentation-dispatcher"], undefined)
  assert.ok(chat["@hh/tool-presentation-dispatcher"])
  assert.equal(chat["@hh/root-session-persistence"], undefined)
  for (const deps of [root, chat])
    assert.equal(deps["@hh/desktop-event-dispatcher"], undefined)
})
