import { watch, type FSWatcher } from "node:fs"
import { dirname, isAbsolute, relative, resolve, sep } from "node:path"

/** The Electron owner watches one repository. Events identify a direct parent to rescan. */
export function watchRepository(
  rootPath: string,
  changed: (directory: string | null) => void,
  failed: (error: Error) => void,
  gitDirectory: string | null = null,
): FSWatcher {
  const root = resolve(rootPath)
  const gitPath = gitDirectory ? resolve(gitDirectory) : null
  const within = (candidate: string, directory: string): boolean => {
    const rel = relative(directory, candidate)
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  }
  const pending = new Set<string | null>()
  let timer: ReturnType<typeof setTimeout> | undefined

  const relevantGitMetadata = (changedPath: string): boolean => {
    if (!gitPath) return false
    const name = relative(gitPath, changedPath).replace(/\\/gu, "/")
    // Loose Git objects and reflogs are implementation details, not new
    // branch/index state. Git commands may create many of these per operation.
    return name === "HEAD" || name === "index" || name === "packed-refs" ||
      name === "FETCH_HEAD" || name === "config" ||
      name.startsWith("refs/")
  }

  function flush(): void {
    timer = undefined
    for (const directory of pending) changed(directory)
    pending.clear()
  }

  function schedule(directory: string | null): void {
    pending.add(directory)
    if (!timer) timer = setTimeout(flush, 80)
  }

  const watcher = watch(root, { recursive: true }, (_eventType, filename) => {
    if (!filename) { schedule(null); return }
    const changedPath = resolve(root, filename.toString())
    if (gitPath && within(changedPath, gitPath)) {
      if (relevantGitMetadata(changedPath)) schedule(null)
      return
    }
    const rel = relative(root, changedPath)
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      schedule(null)
      return
    }
    schedule(dirname(changedPath))
  })
  // Linked Git worktrees may keep HEAD/index in a gitdir outside the visible repository.
  let externalGit: FSWatcher | null = null
  try {
    if (gitPath && !within(gitPath, root)) {
      externalGit = watch(gitPath, { recursive: true }, (_event, filename) => {
        if (!filename || relevantGitMetadata(resolve(gitPath, filename.toString()))) schedule(null)
      })
      externalGit.on("error", error => {
        failed(error)
        watcher.close()
      })
    }
  } catch (error) {
    watcher.close()
    throw error
  }
  watcher.on("error", error => {
    failed(error)
    watcher.close()
  })
  watcher.on("close", () => {
    externalGit?.close()
    if (timer) clearTimeout(timer)
    timer = undefined
    pending.clear()
  })
  return watcher
}
