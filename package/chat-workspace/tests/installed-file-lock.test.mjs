import test from "node:test"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createCatalog } from "../../../backend/src/backend/catalog.ts"
import { error, object, filesystemModes } from "../src/protocol.public.ts"
import { normalize_error } from "@hh/error-contract"
import { createNativeFileLockClient, isFileLockContention } from "@hh/native-file-lock"

const { lockFile, readLockedFile } = createCatalog({ error, object, filesystemModes,
  normalizeError: normalize_error, createNativeFileLockClient, isFileLockContention })

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../../..")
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
