import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, rename, rm, writeFile, readFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { createReadonlyFolderWatcher } from "../../../backend/src/backend/readonly_folder_watch.js"
import { pruneReadOnlyFolders } from "../../../backend/src/backend/catalog.js"

const auditRoot = resolve(import.meta.dir, "../../../.verify-audit")
async function waitFor(condition: () => boolean): Promise<void> {
  const end = Date.now() + 4000
  while (!condition()) {
    if (Date.now() >= end) throw Error("No filesystem change notification")
    await Bun.sleep(25)
  }
}

test("watcher detects rename, move, delete and ancestor rename without polling; releases on close", async () => {
  await mkdir(auditRoot, { recursive: true })
  const tmp = await mkdtemp(join(auditRoot, "readonly-watch-"))
  const root = join(tmp, "repo")
  await mkdir(root)
  const notifications: Array<{ owner: string; directories: (string | null)[] }> = []
  const watcher = createReadonlyFolderWatcher((owner, directories) => {
    notifications.push({ owner, directories })
  })
  try {
    const operations = ["rename", "move", "delete"] as const
    for (const operation of operations) {
      const old = join(root, operation)
      await mkdir(old)
      watcher.track("conversation-a", root, [old])
      await Bun.sleep(150) // Allow the Windows directory notification handle to arm.
      const before = notifications.length
      if (operation === "delete") await rm(old, { recursive: true })
      else await rename(old, join(operation === "move" ? tmp : root, operation + "-new"))
      await waitFor(() => notifications.length > before)
      expect(existsSync(old)).toBe(false)
      expect(notifications.at(-1)?.owner).toBe("conversation-a")
    }

    const ancestor = join(tmp, "outside")
    const selected = join(ancestor, "child")
    await mkdir(selected, { recursive: true })
    watcher.track("conversation-b", root, [selected])
    await Bun.sleep(150)
    const before = notifications.length
    await rename(ancestor, join(tmp, "outside-moved"))
    await waitFor(() => notifications.length > before)
    expect(existsSync(selected)).toBe(false)
    expect(notifications.at(-1)?.owner).toBe("conversation-b")

    watcher.close()
    const finalCount = notifications.length
    await mkdir(join(root, "after-close"))
    await Bun.sleep(180)
    expect(notifications.length).toBe(finalCount)
  } finally {
    watcher.close()
    await rm(tmp, { recursive: true, force: true })
  }
})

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
