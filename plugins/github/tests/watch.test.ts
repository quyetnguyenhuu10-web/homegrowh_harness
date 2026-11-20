import { expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, rename, rmdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { exec } from "dugite"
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

test("checking out a different branch invalidates Git HEAD metadata", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-github-branch-watch-"))
  let watcher: ReturnType<typeof watchRepository> | undefined
  const git = async (args: string[]) => {
    const result = await exec(args, root)
    if (result.exitCode !== 0) throw Error(result.stderr)
  }
  try {
    await git(["init", "-b", "main"])
    await writeFile(join(root, "tracked.txt"), "base\n")
    await git(["add", "."])
    await git(["-c", "user.name=Test", "-c", "user.email=test@invalid.local", "commit", "-m", "base"])
    await git(["checkout", "-b", "feature"])
    const events: Array<string | null> = []
    watcher = watchRepository(root, directory => events.push(directory), cause => { throw cause }, join(root, ".git"))
    await git(["checkout", "main"])
    await until(() => events.includes(null))
    expect(events).toContain(null)
  } finally {
    watcher?.close()
    await rm(root, { recursive: true, force: true })
  }
})
