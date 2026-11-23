import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, rename, rm, writeFile, readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { workspacePermissions } from "./fixtures/workspace_permissions.js"

const { pruneReadOnlyFolders } = workspacePermissions
const auditRoot = resolve(import.meta.dir, "../../../.verify-audit")
const executable = resolve(import.meta.dir, "../../../executable",
  process.platform === "win32" ? "homegrowth_harness.exe" : "homegrowth_harness")
test.skipIf(!existsSync(executable))("prune persists one filtered snapshot and retains surviving paths in order", async () => {
  await mkdir(auditRoot, { recursive: true })
  const tmp = await mkdtemp(join(auditRoot, "readonly-prune-"))
  const one = join(tmp, "one")
  const missing = join(tmp, "missing")
  const three = join(tmp, "three")
  const repoFile = join(tmp, "repo.json")
  try {
    await mkdir(one)
    await mkdir(missing)
    await mkdir(three)
    await writeFile(repoFile, JSON.stringify({ repository: {
      path: tmp, read_only_folders: [one, missing, three],
    } }))
    await rename(missing, join(tmp, "renamed"))
    const first = await pruneReadOnlyFolders(repoFile, tmp, executable)
    expect(first).toEqual({ paths: [one, three], changed: true })
    const saved = JSON.parse(await readFile(repoFile, "utf8"))
    expect(saved.repository.read_only_folders).toEqual([one, three])
    expect(await pruneReadOnlyFolders(repoFile, tmp, executable)).toEqual({
      paths: [one, three], changed: false,
    })
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})
