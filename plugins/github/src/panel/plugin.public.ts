import { readFile, realpath, readdir, stat, lstat } from "node:fs/promises"
import { basename, isAbsolute, join, relative, sep } from "node:path"
import type { ExplorerDirectory, ExplorerEntry, ExplorerRoot, GitChangeScope } from "../explorer/types.js"
import { openGitStatistics } from "../repository/git.js"

import { watchRepository } from "../repository/watch.js"
import { openGitPanelServer } from "./data_server.js";
import type { GitPanelServer } from "./data_server.contract.js";
import type { FSWatcher } from "node:fs"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { is_hh_error, normalize_error, type HHError } from "@hh/error-contract"
import type { GitOverviewSummary } from "../i18n/overview.contract.js"

type Repository = Awaited<ReturnType<typeof openRepository>>
type Instance = {
  repository: Repository | null
  watcher: FSWatcher | null
  server: GitPanelServer | null
  revision: number
  startupError: HHError | null
  initialization: Promise<void> | null
  closing: boolean
  overview?: GitOverviewSummary
}
const instances = new Map<string, Instance>()
const gitError = (cause: unknown, operation: string): HHError =>
  is_hh_error(cause) ? cause : normalize_error(cause, { source: "github", operation })

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const required = (value: unknown): string => {
  if (typeof value !== "string" || !value) throw Error("Expected non-empty string")
  return value
}
const optional = (value: unknown): string | undefined => value === undefined ? undefined : required(value)

/** Git owns repository changes, including its watcher and every pending read.
 * The Host publishes a buffer; only this plugin decides to switch repositories.
 */
async function switchRepository(instance: Instance, repositoryPath: string | null) {
  const prior = instance.initialization
  const switching = (async () => {
    await prior
    if (instance.closing) throw Error("Git panel instance is closing")
    if (repositoryPath && instance.repository && resolve(instance.repository.root().path) === resolve(repositoryPath))
      return { updated: false, revision: instance.revision }
    instance.watcher?.close()
    instance.watcher = null
    instance.repository?.close()
    instance.repository = null
    instance.overview = undefined
    instance.startupError = null
    if (!repositoryPath) { instance.revision++; return {updated:true,revision:instance.revision} }
    try {
      const repository = await openRepository(repositoryPath)
      if (instance.closing) { repository.close(); throw Error("Git panel instance is closing") }
      instance.repository = repository
      if (repository.gitDirectory()) {
        instance.watcher = watchRepository(repository.root().path, () => { instance.revision++ },
          () => { instance.revision++ }, repository.gitDirectory())
      }
    } catch (cause) {
      if (!instance.closing) instance.startupError = gitError(cause, "repository_switch")
    }
    instance.revision++
    if (instance.startupError) throw instance.startupError
    return { updated: true, revision: instance.revision }
  })()
  // Failed switches must not block a subsequent valid repository selection.
  instance.initialization = switching.then(() => undefined, () => undefined)
  return switching
}

function overviewSummary(value: unknown): GitOverviewSummary {
  if (!record(value)) throw Error("Invalid Git overview")
  const bounded = (v: unknown): v is string => typeof v === "string" && v.length <= 2048
  if (value.state === "ready" && value.kind === "diff" &&
    typeof value.additions === "number" && Number.isSafeInteger(value.additions) && value.additions >= 0 &&
    typeof value.deletions === "number" && Number.isSafeInteger(value.deletions) && value.deletions >= 0 &&
    (value.detail === undefined || bounded(value.detail)) && Object.keys(value).every(k => ["state","kind","additions","deletions","detail"].includes(k)))
    return { state:"ready",kind:"diff",additions:value.additions,deletions:value.deletions,...(value.detail === undefined ? {} : {detail:value.detail}) }
  if ((value.state === "loading" || value.state === "unavailable" || value.state === "error") && bounded(value.message) &&
    Object.keys(value).every(k=>["state","message","localizations"].includes(k))) {
    const localizations = value.localizations
    if (localizations !== undefined && (!record(localizations) || !Object.entries(localizations).every(([k,v])=>["vi","en"].includes(k)&&bounded(v))))
      throw Error("Invalid Git overview localizations")
    return {state:value.state,message:value.message,...(localizations === undefined ? {} : {localizations:localizations as Partial<Record<"vi"|"en",string>>})}
  }
  throw Error("Invalid Git overview shape")
}

async function readGit(instance: Instance, operation: string, args: Record<string, unknown>): Promise<unknown> {
  if (operation === "set_repository")
    return switchRepository(instance, required(args.repositoryPath))
  // A renderer can request status while the repository is still opening.
  await instance.initialization
  if (instance.closing) throw Error("Git panel instance is closing")
  if (instance.startupError) throw instance.startupError
  const repo = instance.repository
  if (!repo && operation === "repository_status") return null
  if (!repo) throw Error("Git repository has not been initialized")
  try {
    switch (operation) {
      case "repository_status": return { root: repo.root(), git: repo.gitDirectory() !== null }
      case "root": return repo.root()
      case "comparison_refs": return await repo.comparisonRefs()
      case "commits": return await repo.commits(optional(args.base))
      case "branch_directory": return await repo.branchDirectory(required(args.path), required(args.ref))
      case "branch_file": return await repo.readBranchFile(required(args.path), required(args.ref))
      case "changes": return await repo.changes(required(args.scope) as Parameters<Repository["changes"]>[0],
        optional(args.base), optional(args.commit), args.withStats === undefined ? true : args.withStats === true)
      case "change_diff": return await repo.readChangeDiff(required(args.path),
        required(args.scope) as Parameters<Repository["readChangeDiff"]>[1],
        optional(args.base), optional(args.commit), optional(args.previousPath))
      case "directory": return await repo.loadDirectory(required(args.path))
      case "directory_stats": {
        if (!Array.isArray(args.files) || !args.files.every(x => typeof x === "string"))
          throw Error("Invalid file list")
        return await repo.loadStats(required(args.path), args.files)
      }
      case "file_diff": return await repo.readFileDiff(required(args.path))
      case "release_directory": repo.releaseDirectory(required(args.path)); return { released: true }
      case "revision": return { revision: instance.revision }
      default: throw Error("Unsupported GitHub operation")
    }
  } catch (cause) { throw gitError(cause, operation) }
}

/** GitHub owns all repository data, watchers and panel instances. */
export const application = {
  async request(operation: string, inputValue?: unknown) {
    const request = { input: inputValue }
    const input = record(request.input) ? request.input : {}
    try {
      if (operation === "get_error") return []
      if (operation === "describe") return { pluginId: "github", entry: "panel.html" }
      if (operation === "uninstall") {
        for (const instanceId of [...instances.keys()])
          await application.request("close", { instanceId })
        return { uninstalled: true, message: "Đã gỡ Git View" }
      }
      if (operation === "open") {
        const instanceId = required(input.instanceId)
        if (instances.has(instanceId)) throw Error("Panel instance already exists")
        const repositoryPath = input.repositoryPath === undefined || input.repositoryPath === null || input.repositoryPath === "" ? null : required(input.repositoryPath)
        const instance: Instance = { repository: null, watcher: null, server: null,
          revision: 0, startupError: null, initialization: null, closing: false }
        try {
          const sourceDir = __dirname
          const assets = existsSync(resolve(sourceDir, "panel.html")) ? sourceDir : resolve(sourceDir, "../../dist")
          const rendererOrigin = optional(input.rendererOrigin)
          if (rendererOrigin && rendererOrigin !== "self") {
            const parsed = new URL(rendererOrigin)
            if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" ||
              !parsed.port || parsed.origin !== rendererOrigin)
              throw Error("Invalid embedded Git renderer origin")
          }
          instance.server = await openGitPanelServer(assets,
            (operation, args) => {
              if (rendererOrigin === "self") {
                if (operation === "set_repository") throw Error("Repository changes require authorized process request")
                if (operation === "publish_overview") {
                  if (instance.closing) throw Error("Instance closed")
                  instance.overview = overviewSummary(args.summary)
                  return Promise.resolve({accepted:true})
                }
              }
              return readGit(instance, operation, args)
            }, normalize_error, rendererOrigin)
          instances.set(instanceId, instance)
          // Make the lightweight UI endpoint ready before Git discovers refs,
          // opens subprocesses or installs a watcher. Requests await this same
          // initialization once; closing prevents late watcher ownership.
          instance.initialization = (async () => {
            try {
              if (!repositoryPath) return
              const repository = await openRepository(repositoryPath)
              if (instance.closing) { repository.close(); return }
              instance.repository = repository
              if (repository.gitDirectory()) {
                instance.watcher = watchRepository(repository.root().path, () => { instance.revision++ },
                  () => { instance.revision++ }, repository.gitDirectory())
              }
            } catch (cause) {
              instance.repository?.close()
              instance.repository = null
              if (!instance.closing) instance.startupError = gitError(cause, "repository_open")
            }
          })()
          return { ready: true, url: instance.server.url }
        } catch (cause) {
          instance.watcher?.close()
          instance.repository?.close()
          throw cause
        }
      }
      if (operation === "set_repository") {
        const instanceId = required(input.instanceId)
        const instance = instances.get(instanceId)
        if (!instance || instance.closing) throw Error("Panel instance is not open")
        const result = await switchRepository(instance, input.repositoryPath === null ? null : required(input.repositoryPath))
        if (result.updated) instance.server?.repositoryChanged()
        return result
      }
      if (operation === "overview_context") {
        if (input.repositoryPath === null) return {state:"unavailable",message:"Chưa chọn repository"}
        const repository = await openRepository(required(input.repositoryPath))
        try {
          if (!repository.gitDirectory()) return {state:"unavailable",message:"Thư mục này không phải Git repository"}
          const refs = await repository.comparisonRefs()
          const change = await repository.changes("branch",refs.defaultRef ?? undefined)
          return {state:"ready",kind:"diff",additions:change.additions,deletions:change.deletions,detail:[change.branch,"branch",refs.defaultRef].filter(Boolean).join(" · ")}
        } finally { repository.close() }
      }
      if (operation === "overview") {
        const instance = instances.get(required(input.instanceId))
        if (!instance || instance.closing) throw Error("Panel instance is not open")
        return instance.overview ?? {state:"loading",message:"Đang tải Git"}
      }
      if (operation === "close") {
        const instanceId = required(input.instanceId)
        const instance = instances.get(instanceId)
        if (!instance) return { closed: true }
        instances.delete(instanceId)
        instance.closing = true
        try { await instance.server?.close() }
        finally {
          await instance.initialization
          instance.watcher?.close()
          instance.repository?.close()
        }
        return { closed: true }
      }
      throw Error("Unknown plugin API")
    } catch (cause) {
      throw gitError(cause, operation)
    }
  },
}

// The sole Git plugin backend owns repository enumeration, Git statistics and closing.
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


// Standalone app entry: concrete local lifecycle functions, not RPC.
export function openApplicationPanel(input: unknown) { return application.request("open", input); }
export function closeApplicationPanel(instanceId: string) { return application.request("close", {instanceId}); }
export function stopApplication() { return application.request("uninstall", {}); }
export function gitOverview(instanceId: string) { return application.request("overview", {instanceId}); }
