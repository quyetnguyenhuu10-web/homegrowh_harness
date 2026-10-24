import { openRepository } from "../repository/directory.public.js"
import { watchRepository } from "../repository/watch.js"
import { openGitPanelServer, type GitPanelServer } from "./data_server.js"
import type { FSWatcher } from "node:fs"
import { existsSync } from "node:fs"
import { resolve } from "node:path"
import type { PluginRequest } from "../../../../package/plugin/src/index.js"
import { is_hh_error, normalize_error } from "../../../../package/error_contract/error.mjs"
import type { HHError } from "../../../../package/error_contract/error.mjs"

type Repository = Awaited<ReturnType<typeof openRepository>>
type Instance = {
  repository: Repository | null
  watcher: FSWatcher | null
  server: GitPanelServer | null
  revision: number
  startupError: HHError | null
  initialization: Promise<void> | null
  closing: boolean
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

async function readGit(instance: Instance, operation: string, args: Record<string, unknown>): Promise<unknown> {
  // A renderer can request status while the repository is still opening.
  await instance.initialization
  if (instance.closing) throw Error("Git panel instance is closing")
  if (instance.startupError) throw instance.startupError
  const repo = instance.repository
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
export const plugin = {
  async invoke(request: PluginRequest) {
    const input = record(request.input) ? request.input : {}
    try {
      if (request.api === 1) return []
      if (request.api === 2) return { pluginId: "github", entry: "panel.html" }
      if (request.api === 3) {
        const instanceId = required(input.instanceId)
        if (instances.has(instanceId)) throw Error("Panel instance already exists")
        const repositoryPath = required(input.repositoryPath)
        const instance: Instance = { repository: null, watcher: null, server: null,
          revision: 0, startupError: null, initialization: null, closing: false }
        try {
          const sourceDir = __dirname
          const assets = existsSync(resolve(sourceDir, "panel.html")) ? sourceDir : resolve(sourceDir, "../../dist")
          const rendererOrigin = optional(input.rendererOrigin)
          if (rendererOrigin) {
            const parsed = new URL(rendererOrigin)
            if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" ||
              !parsed.port || parsed.origin !== rendererOrigin)
              throw Error("Invalid embedded Git renderer origin")
          }
          instance.server = await openGitPanelServer(assets,
            (operation, args) => readGit(instance, operation, args), rendererOrigin)
          instances.set(instanceId, instance)
          // Make the lightweight UI endpoint ready before Git discovers refs,
          // opens subprocesses or installs a watcher. Requests await this same
          // initialization once; closing prevents late watcher ownership.
          instance.initialization = (async () => {
            try {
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
      if (request.api === 6) {
        const instanceId = required(input.instanceId)
        const instance = instances.get(instanceId)
        if (!instance || instance.closing) throw Error("Panel instance is not open")
        const repositoryPath = required(input.repositoryPath)
        const prior = instance.initialization
        // The plugin owns its in-place repository lifecycle. No new panel
        // instance, HTTP server or React root is created for a repo change.
        const switching = (async () => {
          await prior
          if (instance.closing) return
          if (instance.repository && resolve(instance.repository.root().path) === resolve(repositoryPath))
            return
          instance.watcher?.close()
          instance.watcher = null
          instance.repository?.close()
          instance.repository = null
          instance.startupError = null
          try {
            const repository = await openRepository(repositoryPath)
            if (instance.closing) { repository.close(); return }
            instance.repository = repository
            if (repository.gitDirectory()) {
              instance.watcher = watchRepository(repository.root().path, () => { instance.revision++ },
                () => { instance.revision++ }, repository.gitDirectory())
            }
          } catch (cause) {
            if (!instance.closing) instance.startupError = gitError(cause, "repository_switch")
          }
          instance.revision++
        })()
        instance.initialization = switching
        await switching
        return { updated: true, revision: instance.revision }
      }
      if (request.api === 5) {
        const instanceId = required(input.instanceId)
        const instance = instances.get(instanceId)
        if (!instance) throw Error("Panel instance is not open")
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
      throw gitError(cause, `api_${request.api}`)
    }
  },
}
