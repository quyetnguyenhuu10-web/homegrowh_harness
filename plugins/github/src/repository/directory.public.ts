import { readFile, realpath, readdir, stat, lstat } from "node:fs/promises"
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path"
import type { ExplorerDirectory, ExplorerEntry, ExplorerRoot, GitChangeScope } from "../explorer/types.js"
import { openGitStatistics } from "./git.js"

const alphabetical = new Intl.Collator("en", { sensitivity: "base", numeric: true })

/** Repo paths are chosen at Electron launch, never by the renderer. */
export async function openRepository(path: string) {
  const root = await realpath(resolve(path))
  if (!(await stat(root)).isDirectory()) throw new Error(`Repository path is not a directory: ${path}`)
  const git = await openGitStatistics(root)
  const knownDirectories = new Set([root])
  const enumeratedDirectories = new Set<string>()
  const loadedChildren = new Map<string, ExplorerEntry[]>()
  const activeStats = new Set<{ path: string; controller: AbortController }>()
  const activeLoads = new Set<{ path: string; valid: boolean }>()
  const insideRoot = (candidate: string): boolean => {
    const rel = relative(root, candidate)
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  }
  const isBelow = (candidate: string, parent: string): boolean =>
    candidate === parent || (candidate.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`))

  return {
    close(): void {
      for (const pending of activeStats) pending.controller.abort()
      git?.close()
    },
    gitDirectory(): string | null { return git?.gitDirectory ?? null },
    root(): ExplorerRoot { return { name: basename(root) || root, path: root } },
    async comparisonRefs() {
      if (!git) throw new Error("Directory is not a Git repository")
      return git.comparisonRefs()
    },
    async commits(base?: string) {
      if (!git) throw new Error("Directory is not a Git repository")
      return git.commits(base)
    },
    async branchDirectory(directory: string, ref: string) {
      if (typeof directory !== "string" || !isAbsolute(directory)) throw new Error("Invalid directory path")
      const requested = resolve(directory)
      if (!insideRoot(requested)) throw new Error("Directory is outside the repository")
      if (!git) throw new Error("Directory is not a Git repository")
      const children = await git.branchDirectory(requested, ref)
      // Git rev-parse returns forward-slash Windows paths. Every Explorer
      // node needs the owner's canonical paths or expanding a child fails to
      // match the node id and the loaded result is silently discarded.
      return { path: requested, children: children.map(child => ({
        ...child, path: join(requested, child.name),
      })) }
    },
    async readBranchFile(file: string, ref: string) {
      if (typeof file !== "string" || !isAbsolute(file)) throw new Error("Invalid file path")
      const requested = resolve(file)
      if (!insideRoot(requested) || requested === root) throw new Error("File is outside the repository")
      if (!git) throw new Error("Directory is not a Git repository")
      const content = await git.branchFile(requested, ref)
      return content.includes("\0") ? { path: requested, kind: "binary" as const } :
        { path: requested, kind: "file" as const, content }
    },
    async changes(scope: GitChangeScope, base?: string, commit?: string, withStats = true) {
      if (!git) throw new Error("Directory is not a Git repository")
      const result = await git.changes(scope, base, commit, withStats)
      return { ...result, files: result.files.map(file => ({ ...file, path: join(root, file.path) })) }
    },
    async readChangeDiff(file: string, scope: GitChangeScope, base?: string, commit?: string,
      previousPath?: string) {
      if (typeof file !== "string" || !isAbsolute(file)) throw new Error("Invalid file path")
      const requested = resolve(file)
      if (!insideRoot(requested) || requested === root) throw new Error("File is outside the repository")
      if (!git) throw new Error("Directory is not a Git repository")
      // Deleted files have no working-tree stat or realpath. Git reads them
      // from the repository objects, with validated path and ref arguments.
      const patch = await git.changeDiff(requested, scope, base, commit, previousPath)
      if (/^(?:Binary files |GIT binary patch)/mu.test(patch)) {
        return { path: requested, kind: "binary" as const }
      }
      return { path: requested, kind: "diff" as const, patch }
    },
    async readFileDiff(file: string) {
      if (typeof file !== "string" || !isAbsolute(file)) throw new Error("Invalid file path")
      const requested = resolve(file)
      if (!insideRoot(requested) || requested === root) throw new Error("File is outside the repository")
      if (!(await lstat(requested)).isFile() || !insideRoot(await realpath(requested))) {
        throw new Error("Selected path is not a regular file inside the repository")
      }
      const patch = await git?.diffFile(requested) ?? ""
      // Unchanged files still open as syntax-highlighted source, not a fabricated diff.
      return patch ? { path: requested, kind: "diff" as const, patch } :
        { path: requested, kind: "file" as const, content: await readFile(requested, "utf8") }
    },
    isEnumerated(pathToCheck: string): boolean {
      return enumeratedDirectories.has(resolve(pathToCheck))
    },
    releaseDirectory(pathToRelease: string): void {
      if (typeof pathToRelease !== "string" || !isAbsolute(pathToRelease)) throw new Error("Invalid directory path")
      const requested = resolve(pathToRelease)
      if (!knownDirectories.has(requested)) throw new Error("Directory is not part of the loaded repository tree")
      for (const pending of activeLoads) {
        if (isBelow(pending.path, requested)) pending.valid = false
      }
      for (const pending of activeStats) {
        if (isBelow(pending.path, requested)) pending.controller.abort()
      }
      for (const known of knownDirectories) {
        if (known !== requested && isBelow(known, requested)) knownDirectories.delete(known)
      }
      for (const enumerated of enumeratedDirectories) {
        if (isBelow(enumerated, requested)) enumeratedDirectories.delete(enumerated)
      }
      for (const directory of loadedChildren.keys()) {
        if (isBelow(directory, requested)) loadedChildren.delete(directory)
      }
    },
    async loadStats(pathToLoad: string, files: string[]) {
      if (typeof pathToLoad !== "string" || !isAbsolute(pathToLoad)) throw new Error("Invalid directory path")
      const directory = resolve(pathToLoad)
      const children = loadedChildren.get(directory)
      if (!children || !knownDirectories.has(directory)) throw new Error("Directory is not loaded")
      if (!Array.isArray(files) || !files.every(file => typeof file === "string")) {
        throw new Error("Invalid Git statistics file paths")
      }
      const requested = new Set(files)
      const eligible = children.filter(child => child.type === "file" && requested.has(child.path))
      if (eligible.length !== requested.size) throw new Error("Git statistics path is not a loaded file")
      if (!eligible.length) return { path: directory, status: "ready" as const, requested: [], changes: [] }
      const pending = { path: directory, controller: new AbortController() }
      activeStats.add(pending)
      try {
        const stats = await git?.annotate(eligible, pending.controller.signal) ?? new Map()
        if (pending.controller.signal.aborted || loadedChildren.get(directory) !== children) {
          return { path: directory, status: "stale" as const, requested: [], changes: [] }
        }
        return {
          path: directory, status: "ready" as const, requested: files,
          changes: [...stats].map(([filePath, lines]) => ({ path: filePath, ...lines })),
        }
      } catch (error) {
        if (pending.controller.signal.aborted) {
          return { path: directory, status: "stale" as const, requested: [], changes: [] }
        }
        throw error
      } finally {
        activeStats.delete(pending)
      }
    },
    async loadDirectory(pathToLoad: string): Promise<ExplorerDirectory> {
      if (typeof pathToLoad !== "string" || !isAbsolute(pathToLoad)) throw new Error("Invalid directory path")
      const requested = resolve(pathToLoad)
      if (!knownDirectories.has(requested)) throw new Error("Directory is not part of the loaded repository tree")
      const operation = { path: requested, valid: true }
      activeLoads.add(operation)
      try {
        const canonical = await realpath(requested)
        if (!operation.valid || !knownDirectories.has(requested)) throw new Error("Directory load was released")
        if (!insideRoot(canonical)) throw new Error("Directory is outside the repository")
        if (!(await lstat(requested)).isDirectory()) throw new Error("Requested entry is not a directory")
        const items = await readdir(requested, { withFileTypes: true })
        if (!operation.valid || !knownDirectories.has(requested)) throw new Error("Directory load was released")
        items.sort((a, b) => {
          if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
          return alphabetical.compare(a.name, b.name) || a.name.localeCompare(b.name)
        })
        const children: ExplorerEntry[] = items.map(entry => {
          const childPath = join(requested, entry.name)
          if (entry.isSymbolicLink()) return { name: entry.name, path: childPath, type: "symlink" }
          if (entry.isDirectory()) {
            knownDirectories.add(childPath)
            return { name: entry.name, path: childPath, type: "directory", enumerated: false, children: [] }
          }
          return { name: entry.name, path: childPath, type: entry.isFile() ? "file" : "other" }
        })
        if (!operation.valid || !knownDirectories.has(requested)) throw new Error("Directory load was released")
        enumeratedDirectories.add(requested)
        const previous = loadedChildren.get(requested)
        // Re-enumerating the same level must not invalidate an in-flight Git
        // request. File contents may change without changing the node list.
        if (!previous || previous.length !== children.length || previous.some((child, index) =>
          child.path !== children[index]?.path || child.type !== children[index]?.type)) {
          loadedChildren.set(requested, children)
        }
        return { path: requested, children }
      } finally {
        activeLoads.delete(operation)
      }
    },
  }
}
