import { resolve } from "node:path"
import { openRepository } from "./repository.js"
import { openFilePanelServer, type FilePanelServer } from "./server.js"
import { normalize_error, type HHError } from "@hh/error-contract"
import { resolveVscodeIconsTreeIcon } from "@hh/file-explorer-icons"

type Repository = Awaited<ReturnType<typeof openRepository>>
type Instance = {
  repository: Repository | null; server: FilePanelServer | null; epoch: number
  tail: Promise<void>; closed: boolean; failure: HHError | null
  opening: Promise<FilePanelServer> | null; teardown: Promise<{ closed: boolean }> | null
}
const instances = new Map<string, Instance>()
const errors: HHError[] = []
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value)
const text = (value: unknown): string => { if (typeof value !== "string") throw Error("Expected string"); return value }
const required = (value: unknown) => { const result = text(value); if (!result) throw Error("Expected nonempty string"); return result }
const normalize = (cause: unknown, operation: string) => normalize_error(cause, { source: "open-file", operation })
function enqueue<T>(instance: Instance, operation: () => Promise<T>): Promise<T> {
  const result = instance.tail.then(async () => {
    if (instance.closed) throw Error("Panel is closed")
    return operation()
  })
  // An explicit subsequent operation can proceed after failure; no implicit retry.
  instance.tail = result.then(() => undefined, () => undefined)
  return result
}
async function switchRepository(instance: Instance, path: string, force = false) {
  if (!force && instance.repository && resolve(path) === instance.repository.root.path) return { updated: false, revision: instance.epoch }
  instance.repository?.close(); instance.repository = null
  instance.failure = null
  instance.epoch++
  try {
    const repository = await openRepository(path, normalize_error)
    if (instance.closed) { repository.close(); throw Error("Panel closed during repository initialization") }
    instance.repository = repository
    return { updated: true, revision: instance.epoch }
  } catch (cause) { instance.failure = normalize(cause, "set_repository"); throw instance.failure }
}
async function dispatch(instance: Instance, operation: string, args: Record<string, unknown>) {
  return enqueue(instance, async () => {
    if (operation === "set_repository") return switchRepository(instance, required(args.repositoryPath), args.force === true)
    if (instance.failure) throw instance.failure
    const repository = instance.repository
    if (!repository) throw Error("Repository is not initialized")
    if (operation === "status") return { ...repository.root, epoch: instance.epoch, revision: repository.changes(0).revision }
    const tabKey = args.tabKey === undefined ? 0 : args.tabKey
    if (!Number.isSafeInteger(tabKey) || typeof tabKey !== "number" || tabKey < 0)
      throw Error("Invalid tab key")
    if (operation === "release_tab") return repository.releaseTab(tabKey)
    if (args.epoch !== instance.epoch) throw Error("Stale repository generation")
    switch (operation) {
      case "directory": return repository.directory(text(args.path), tabKey)
      case "file": return repository.file(required(args.path), tabKey)
      case "release": return repository.release(text(args.path), tabKey)
      case "changes": {
        if (!Number.isSafeInteger(args.since) || Number(args.since) < 0) throw Error("Invalid revision")
        return repository.changes(Number(args.since))
      }
      default: throw Error("Unsupported Open File operation")
    }
  })
}
async function close(instanceId: string): Promise<{ closed: boolean }> {
  const instance = instances.get(instanceId)
  if (!instance) return { closed: true }
  if (instance.teardown) return instance.teardown
  instance.closed = true
  instance.repository?.close()
  instance.teardown = (async () => {
    try {
      // If close races endpoint startup, the closing owner still releases that endpoint.
      const server = instance.server ?? await instance.opening
      await instance.tail
      await server?.close()
    } finally { instances.delete(instanceId) }
    return { closed: true }
  })()
  return instance.teardown
}

/** Public lifecycle owner; Host transports lifecycle only, never file contents. */
export const plugin = {
  async invoke(request: { api: number; input?: unknown }): Promise<unknown> {
    const input = record(request.input) ? request.input : {}
    try {
      if (request.api === 1) return errors.splice(0)
      if (request.api === 2) return { pluginId: "open-file", entry: "panel.html" }
      if (request.api === 5) return await close(required(input.instanceId))
      if (request.api === 7) {
        const results = await Promise.allSettled([...instances.keys()].map(close))
        const failures = results.filter((result): result is PromiseRejectedResult => result.status === "rejected")
        if (failures.length) throw new AggregateError(failures.map(result => result.reason), "Open File cleanup failed")
        return { uninstalled: true }
      }
      if (request.api === 6) {
        const instance = instances.get(required(input.instanceId))
        if (!instance) throw Error("Panel is not open")
        return await enqueue(instance, () => switchRepository(instance, required(input.repositoryPath)))
      }
      if (request.api === 3) {
        const id = required(input.instanceId)
        if (instances.has(id)) throw Error("Panel instance already exists")
        const path = required(input.repositoryPath)
        const origin = input.rendererOrigin === undefined ? undefined : required(input.rendererOrigin)
        if (origin && !/^http:\/\/127\.0\.0\.1:[0-9]+$/u.test(origin)) throw Error("Invalid renderer origin")
        const instance: Instance = { repository: null, server: null, tail: Promise.resolve(), epoch: 0, closed: false, failure: null, opening: null, teardown: null }
        instances.set(id, instance)
        try {
          instance.opening = openFilePanelServer(__dirname, (operation, args) => dispatch(instance, operation, args), origin,
            resolveVscodeIconsTreeIcon, normalize_error)
          instance.server = await instance.opening
          if (instance.closed) throw Error("Panel closed during endpoint startup")
          // Endpoint/skeleton can paint before filesystem initialization; all reads await the same queue.
          void enqueue(instance, () => switchRepository(instance, path)).catch(cause => {
            if (!instance.closed) instance.failure = normalize(cause, "open")
          })
          return { ready: true, url: instance.server.url }
        } catch (cause) {
          try { await close(id) }
          catch (cleanup) { throw new AggregateError([cause, cleanup], "Panel startup and cleanup failed") }
          throw cause
        }
      }
      throw Error("Unknown Open File API")
    } catch (cause) {
      const error = normalize(cause, `api_${request.api}`)
      errors.push(error); if (errors.length > 32) errors.shift()
      throw error
    }
  },
}
