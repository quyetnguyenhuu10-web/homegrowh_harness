import { existsSync, watch, type FSWatcher } from "node:fs"
import { dirname, join, resolve, sep } from "node:path"

/** Owns OS watchers only for the currently displayed conversation. */
export function createReadonlyFolderWatcher(changed: (conversationId: string, directories: (string | null)[]) => void) {
  let active: { id: string; root: string; paths: string[] } | null = null
  let watchers: FSWatcher[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  const pending = new Set<string | null>()
  const notify = (directory: string | null) => {
    pending.add(directory)
    // Coalesce within a fixed interval: Windows can flood rename events when
    // a watched directory is removed. Resetting the timer starves delivery.
    if (timer) return
    timer = setTimeout(() => {
      timer = undefined
      const id = active?.id
      const directories = [...pending]
      pending.clear()
      if (id) changed(id, directories)
    }, 80)
  }
  const close = () => {
    active = null
    if (timer) clearTimeout(timer)
    timer = undefined
    pending.clear()
    for (const watcher of watchers) watcher.close()
    watchers = []
  }
  const track = (id: string, root: string, paths: readonly string[]) => {
    if (active?.id === id && active.root === root
      && active.paths.length === paths.length && active.paths.every((path, i) => path === paths[i])) return
    close()
    active = { id, root, paths: [...paths] }
    const targets = new Map<string, { path: string; recursive: boolean }>()
    const add = (path: string, recursive: boolean) => {
      const key = process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path)
      const existing = targets.get(key)
      if (!existing || recursive) targets.set(key, { path, recursive })
    }
    add(root, true)
    // Watch each ancestor nonrecursively: moving an ancestor removes the old
    // selected path even when its own watcher stops receiving notifications.
    const addAncestors = (path: string) => {
      let current = resolve(path)
      while (dirname(current) !== current) {
        current = dirname(current)
        add(current, false)
      }
    }
    addAncestors(root)
    // The parent observes removal/rename of a selected directory. Watching
    // that directory itself can repeatedly emit rename events after deletion.
    for (const path of paths) addAncestors(path)
    const related = (path: string, subject: string) => {
      const left = process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path)
      const right = process.platform === "win32" ? resolve(subject).toLowerCase() : resolve(subject)
      return left === right || left.startsWith(right + sep) || right.startsWith(left + sep)
    }
    for (const target of targets.values()) {
      try {
        const watcher = watch(target.path, { recursive: target.recursive }, (event, filename) => {
          if (!active || active.id !== id) return
          if (event === "rename" && !existsSync(target.path)) {
            watcher.close()
            notify(null)
            return
          }
          const changedPath = filename ? join(target.path, filename.toString()) : null
          if (changedPath && !related(changedPath, root)
            && !paths.some(path => related(changedPath, path))) return
          notify(changedPath ? dirname(changedPath) : null)
        })
        watcher.on("error", () => { watcher.close(); notify(null) })
        watchers.push(watcher)
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== "ENOENT"
          && (cause as NodeJS.ErrnoException).code !== "ENOTDIR") notify(null)
      }
    }
  }
  return { track, close }
}
