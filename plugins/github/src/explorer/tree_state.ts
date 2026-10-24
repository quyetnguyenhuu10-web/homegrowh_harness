import type { ExplorerEntry, ExplorerDirectoryStats } from "./types.js"

/** Clear materialized descendants when a directory is collapsed. */
export function releaseDirectory(root: ExplorerEntry, directory: string): ExplorerEntry {
  if (root.path === directory) return { ...root, enumerated: false, children: [] }
  if (!root.children) return root
  let changed = false
  const children = root.children.map(child => {
    const updated = releaseDirectory(child, directory)
    if (updated !== child) changed = true
    return updated
  })
  return changed ? { ...root, children } : root
}

/** A path boundary check that does not confuse "src" with "src-old". */
export function inDirectory(path: string, directory: string): boolean {
  const separator = directory.includes("\\") ? "\\" : "/"
  return path === directory || path.startsWith(directory.endsWith(separator) ? directory : `${directory}${separator}`)
}

/** Only visible, already enumerated directories are eligible for watcher refresh. */
export function visibleDirectories(root: ExplorerEntry, expanded: ReadonlySet<string>): string[] {
  const result: string[] = []
  const visit = (node: ExplorerEntry): void => {
    if (node.type !== "directory" || !node.enumerated || !expanded.has(node.path)) return
    result.push(node.path)
    for (const child of node.children ?? []) visit(child)
  }
  visit(root)
  return result
}

export function findEntry(root: ExplorerEntry, path: string): ExplorerEntry | null {
  if (root.path === path) return root
  for (const child of root.children ?? []) {
    const found = findEntry(child, path)
    if (found) return found
  }
  return null
}

/** Apply a requested subset of files, preserving stats for other loaded files. */
export function applyGitStats(root: ExplorerEntry, stats: ExplorerDirectoryStats): ExplorerEntry {
  if (root.path === stats.path) {
    const requested = new Set(stats.requested)
    const changes = new Map(stats.changes.map(item => [item.path, item]))
    let changed = false
    const children = (root.children ?? []).map(child => {
      if (child.type !== "file" || !requested.has(child.path)) return child
      const count = changes.get(child.path)
      if ((!count && !child.git) ||
          (count && child.git?.additions === count.additions && child.git.deletions === count.deletions)) {
        return child
      }
      changed = true
      const { git: _previous, ...rest } = child
      return count ? { ...rest, git: { additions: count.additions, deletions: count.deletions } } : rest
    })
    return changed ? { ...root, children } : root
  }
  if (!root.children) return root
  let changed = false
  const children = root.children.map(child => {
    const updated = applyGitStats(child, stats)
    if (updated !== child) changed = true
    return updated
  })
  return changed ? { ...root, children } : root
}

/** Replace one enumerated level, preserving independently loaded descendants. */
export function applyDirectory(root: ExplorerEntry, directory: string, children: ExplorerEntry[]): ExplorerEntry {
  if (root.path === directory) {
    const existing = new Map((root.children ?? []).map(child => [child.path, child]))
    const updated = children.map(child => {
        const previous = existing.get(child.path)
        if (child.type === "directory" && previous?.type === "directory" && previous.enumerated) {
          return previous
        }
        // Preserve visible Git badges across watcher reloads. A subsequent
        // statistics request will update them without an empty intermediate row.
        if (child.type === "file" && previous?.type === "file" && previous.name === child.name) {
          return previous
        }
        return child
    })
    if (root.enumerated && updated.length === (root.children?.length ?? 0) &&
        updated.every((child, index) => child === root.children?.[index])) {
      return root
    }
    return { ...root, enumerated: true, children: updated }
  }
  if (!root.children) return root
  let changed = false
  const updated = root.children.map(child => {
    const next = applyDirectory(child, directory, children)
    if (next !== child) changed = true
    return next
  })
  return changed ? { ...root, children: updated } : root
}
