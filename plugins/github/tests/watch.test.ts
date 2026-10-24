import { expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, rename, rmdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { watchRepository } from "../src/repository/watch.js"

async function until(check: () => boolean): Promise<void> {
  for (let count = 0; count < 100; count++) {
    if (check()) return
    await Bun.sleep(50)
  }
  throw new Error("Filesystem watcher did not report the expected directory")
}

test("recursive watcher reports the affected directory for create, rename and delete", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-github-watch-"))
  let watcher: ReturnType<typeof watchRepository> | undefined
  try {
    const nested = join(root, "src")
    await mkdir(nested)
    const directories: Array<string | null> = []
    const errors: Error[] = []
    watcher = watchRepository(root, directory => { directories.push(directory) }, error => { errors.push(error) })

    const file = join(nested, "new.txt")
    await writeFile(file, "new")
    await until(() => directories.includes(nested))
    directories.length = 0
    const renamed = join(nested, "renamed.txt")
    await rename(file, renamed)
    await until(() => directories.includes(nested))
    directories.length = 0
    await rm(renamed)
    await until(() => directories.includes(nested))
    directories.length = 0
    const folder = join(root, "added-folder")
    await mkdir(folder)
    await until(() => directories.includes(root))
    directories.length = 0
    const movedFolder = join(root, "renamed-folder")
    await rename(folder, movedFolder)
    await until(() => directories.includes(root))
    directories.length = 0
    await rmdir(movedFolder)
    await until(() => directories.includes(root))
    expect(errors).toEqual([])
    watcher.close()
    watcher = undefined
    directories.length = 0
    await writeFile(join(nested, "after-close.txt"), "not watched")
    await Bun.sleep(180)
    expect(directories).toEqual([])
  } finally {
    watcher?.close()
    await rm(root, { recursive: true, force: true })
  }
})
