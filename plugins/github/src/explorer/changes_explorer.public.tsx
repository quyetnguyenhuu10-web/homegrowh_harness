import { useLayoutEffect, useMemo, useRef } from "react"
import type { ExplorerClient, ExplorerEntry, GitChangedFile } from "./types.js"

/**
 * The original Explorer renders review scopes too. This adapter only provides
 * directories from Git's changed-path snapshot; it does not implement another
 * tree UI, draw custom icons, or scan the working tree.
 */
export function useChangesExplorer(explorer: ExplorerClient, root: string | null,
  files: readonly GitChangedFile[], filter: string): ExplorerClient {
  const snapshot = useMemo(() => {
    const directories = new Map<string, Map<string, ExplorerEntry>>()
    const separator = root?.includes("\\") ? "\\" : "/"
    const basename = (path: string) => path.split(/[\\/]/u).at(-1) ?? path
    if (root) directories.set(root, new Map())
    for (const file of files) {
      if (!root) break
      if (!file.path.startsWith(root + separator)) continue
      const relativePath = file.path.slice(root.length + 1)
      if (!relativePath) continue
      if (filter && !relativePath.toLocaleLowerCase().includes(filter.toLocaleLowerCase())) continue
      let parent = root
      const parts = relativePath.split(separator)
      for (const name of parts.slice(0, -1)) {
        const path = `${parent}${separator}${name}`
        const entries = directories.get(parent)!
        if (!entries.has(path)) entries.set(path, { name, path, type: "directory" })
        if (!directories.has(path)) directories.set(path, new Map())
        parent = path
      }
      directories.get(parent)!.set(file.path, {
        name: basename(file.path), path: file.path, type: "file",
        git: { additions: file.additions, deletions: file.deletions },
      })
    }
    return { directories, counts: new Map(files.map(file => [file.path, file])) }
  }, [root, files, filter])
  const current = useRef(snapshot)
  const listeners = useRef(new Set<(path: string | null) => void>())
  useLayoutEffect(() => {
    if (current.current === snapshot) return
    current.current = snapshot
    // Tell the original Explorer to refresh its materialized directories,
    // preserving Arborist's tree instance, expansion and scroll position.
    for (const listener of listeners.current) listener(null)
  }, [snapshot])

  return useMemo(() => {
    const basename = (path: string) => path.split(/[\\/]/u).at(-1) ?? path
    return {
      ...explorer,
      root: async () => root ? { name: basename(root), path: root } : null,
      loadDirectory: async (path: string) => {
        const entries = current.current.directories.get(path)
        if (!entries) throw new Error("Folder does not belong to this comparison")
        const children = [...entries.values()].sort((a, b) =>
          Number(b.type === "directory") - Number(a.type === "directory") ||
          a.name.localeCompare(b.name, "en", { numeric: true }))
        return { path, children }
      },
      loadStats: async (path: string, requested: string[]) => ({
        path, status: "ready" as const, requested,
        changes: requested.flatMap(file => {
          const stat = current.current.counts.get(file)
          return stat ? [{ path: file, additions: stat.additions, deletions: stat.deletions }] : []
        }),
      }),
      releaseDirectory: async () => undefined,
      onDirectoryChanged: (listener: (path: string | null) => void) => {
        listeners.current.add(listener)
        return () => { listeners.current.delete(listener) }
      },
    }
  }, [explorer, root])
}
