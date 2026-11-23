import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { createReadonlyFolderWatcher } from "../src/backend/readonly_folder_watch.js"

const auditRoot = resolve(import.meta.dir, "../../.verify-audit")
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
