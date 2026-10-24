import { copyFile, readFile, realpath, rm, writeFile } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"
import { PluginRegistry } from "../../../package/plugin/src/index.js"
import { parseManifest } from "../../../package/plugin/src/loader/manifest.js"
import { createProcessBuffer } from "../../../package/plugin/runtime/process_buffer.mjs"
import type { PluginApiHandle, PluginHandle } from "../../../package/plugin/src/plugin.js"
import type { PluginResult } from "../../../package/plugin/src/result.js"
import type { ExtensionSpec } from "./extension_catalog.owner.js"
import { error } from "./desktop_protocol.public.js"

type ProcessBuffer = ReturnType<typeof createProcessBuffer>
type Resident = { handle: PluginHandle; buffer?: ProcessBuffer; stagedPaths?: string[] }

/**
 * Sole owner of extension execution in the Electron Host.
 * - embedded: PluginRegistry loads both UI-related logic and backend in Host.
 * - process: Host forks the registered worker. Only metadata is read in Host;
 *   PluginRegistry and the actual backend module execute in the worker.
 * Plugin packages cannot choose or spawn their own backend process.
 */
export function createExtensionRuntimeOwner(root: string) {
  const residents = new Map<string, Resident>()
  const loading = new Map<string, Promise<Resident>>()
  const staged = new Map<string, Resident>()
  const staging = new Map<string, Promise<Resident>>()

  const load = async (spec: ExtensionSpec): Promise<Resident> => {
    const packageDirectory = resolve(root, "plugins", spec.directory ?? spec.id)
    const manifestPath = resolve(packageDirectory, "plugin.json")
    const contents: unknown = JSON.parse(await readFile(manifestPath, "utf8"))
    const parsed = parseManifest(contents, { manifestPath })
    if (parsed.error !== null) throw parsed.error
    const manifest = parsed.value
    if (manifest.id !== spec.id || !manifest.capabilities?.provides.some(p =>
      p.capability === spec.capability))
      throw error("extension_resolve", "Extension manifest does not provide declared capability",
        [{ extensionId: spec.id, capability: spec.capability }])

    if (spec.logicMode === "embedded") {
      // Node caches ESM/CJS modules by resolved filename. Reusing plugin.json
      // after an agent rebuild would silently keep executing old code.
      // Stage a fresh entry next to the actual one; its relative imports keep
      // the normal plugin package resolution and Host keeps logic embedded.
      const entry = resolve(packageDirectory, manifest.execution.entry)
      const actualDirectory = await realpath(packageDirectory)
      const actualEntry = await realpath(entry)
      const offset = relative(actualDirectory, actualEntry)
      if (!offset || offset === ".." || offset.startsWith(".." + sep) || isAbsolute(offset))
        throw error("extension_resolve", "Embedded extension entry escapes its plugin directory",
          [{ extensionId: spec.id, entry }])
      const suffix = randomUUID().replaceAll("-", "")
      const extension = extname(entry)
      const stagedEntry = resolve(dirname(entry),
        `${basename(entry, extension)}.hh-agent-${suffix}${extension}`)
      const stagedManifest = resolve(packageDirectory, `.hh-agent-${suffix}.json`)
      try {
        await copyFile(entry, stagedEntry)
        await writeFile(stagedManifest, JSON.stringify({ ...manifest,
          execution: { ...manifest.execution,
            entry: relative(packageDirectory, stagedEntry).replaceAll("\\", "/") },
        }), { flag: "wx" })
        const plugin = await new PluginRegistry().load(stagedManifest)
        if (plugin.error !== null) throw plugin.error
        return { handle: plugin.value, stagedPaths: [stagedEntry, stagedManifest] }
      } catch (cause) {
        await Promise.all([rm(stagedManifest, { force: true }), rm(stagedEntry, { force: true })])
        throw cause
      }
    }
    if (spec.logicMode !== "process" || !spec.processEntry || !spec.processOrder)
      throw error("extension_resolve", "Extension execution mode is invalid", [{ extensionId: spec.id }])
    // The manifest and Host's TOML must agree on precisely which backend code
    // executes. No fallback to a plugin-supplied bridge that forks a child.
    if (manifest.execution.entry.replace(/^\.\//, "") !== spec.processEntry)
      throw error("extension_resolve", "Extension process entry disagrees with manifest",
        [{ extensionId: spec.id, declared: spec.processEntry, manifest: manifest.execution.entry }])
    const entry = resolve(packageDirectory, spec.processEntry)
    const actualDirectory = await realpath(packageDirectory)
    const actualEntry = await realpath(entry)
    const offset = relative(actualDirectory, actualEntry)
    if (!offset || offset === ".." || offset.startsWith(".." + sep) || isAbsolute(offset))
      throw error("extension_resolve", "Extension process entry escapes its plugin directory",
        [{ extensionId: spec.id, entry }])
    const worker = pathToFileURL(resolve(root, "package/plugin/runtime/managed_worker.mjs"))
    const buffer = createProcessBuffer(worker, { args: [manifestPath, spec.processOrder] })
    const apis: PluginApiHandle[] = manifest.apis.map(api => ({
      id: api.id, name: api.name, input: api.input, output: api.output,
      invoke: (input: unknown): Promise<PluginResult<unknown>> => {
        if (input === null || typeof input !== "object" || Array.isArray(input))
          return Promise.resolve({ value: null, error: {
            source: "plugin_loader", operation: "api_invoke", type: "validation_error",
            message: "Plugin API input must be an object", data: [{ api: api.name }], causes: [],
          } })
        return buffer.invoke({ api: api.id, input: input as Record<string, unknown> }) as Promise<PluginResult<unknown>>
      },
    }))
    const handle: PluginHandle = {
      manifest, apis,
      call(name, ...args) {
        const descriptor = manifest.apis.find(item => item.name === name)
        const handler = apis.find(item => item.name === name)
        if (!descriptor || !handler || typeof descriptor.input !== "object" ||
          descriptor.input === null || !Array.isArray(descriptor.input.required) ||
          descriptor.input.required.length !== args.length) {
          return Promise.resolve({ value: null, error: {
            source: "plugin_loader", operation: "argument_map", type: "protocol_error",
            message: "Plugin API positional argument mapping failed", data: [{ name }], causes: [],
          } })
        }
        const input: Record<string, unknown> = {}
        for (const [index, key] of descriptor.input.required.entries()) {
          if (typeof key !== "string") throw Error("Invalid required API argument name")
          input[key] = args[index]
        }
        return handler.invoke(input)
      },
    }
    return { handle, buffer }
  }

  const resolveExtension = async (spec: ExtensionSpec): Promise<PluginHandle> => {
    const previous = residents.get(spec.id)
    if (previous) return previous.handle
    let creating = loading.get(spec.id)
    if (!creating) {
      creating = load(spec)
      loading.set(spec.id, creating)
    }
    try {
      const loaded = await creating
      residents.set(spec.id, loaded)
      return loaded.handle
    } finally {
      if (loading.get(spec.id) === creating) loading.delete(spec.id)
    }
  }

  const disposeResident = async (resident: Resident): Promise<void> => {
    try { await resident.buffer?.close() }
    finally {
      if (resident.stagedPaths)
        for (const path of resident.stagedPaths) await rm(path, { force: true })
    }
  }
  const releaseExtension = async (id: string): Promise<void> => {
    // Do not race installation/startup. A release ends the Host-owned lifetime
    // even if it occurs during initial construction.
    const creating = loading.get(id)
    if (creating) await creating.catch(() => undefined)
    const current = residents.get(id)
    if (!current) return
    residents.delete(id)
    await disposeResident(current)
  }
  /** Loads a validated replacement independently of the live installed
   * instance. A bad rebuild must never evict the working backend. */
  const stageExtension = async (spec: ExtensionSpec): Promise<PluginHandle> => {
    if (staging.has(spec.id) || staged.has(spec.id))
      throw error("extension_stage", "Extension replacement is already staged", [{ id: spec.id }])
    const task = load(spec)
    staging.set(spec.id, task)
    try {
      const candidate = await task
      staged.set(spec.id, candidate)
      return candidate.handle
    } finally { staging.delete(spec.id) }
  }
  const discardStaged = async (id: string): Promise<void> => {
    const pending = staging.get(id)
    if (pending) await pending.catch(() => undefined)
    const candidate = staged.get(id)
    if (!candidate) return
    staged.delete(id)
    await disposeResident(candidate)
  }
  const promoteStaged = async (id: string): Promise<void> => {
    const candidate = staged.get(id)
    if (!candidate) throw error("extension_stage", "No validated extension replacement exists", [{ id }])
    await releaseExtension(id)
    staged.delete(id)
    residents.set(id, candidate)
  }
  const shutdown = async () => {
    for (const id of new Set([...staged.keys(), ...staging.keys()]))
      await discardStaged(id)
    for (const id of new Set([...residents.keys(), ...loading.keys()]))
      await releaseExtension(id)
  }
  return { resolveExtension, releaseExtension, stageExtension, discardStaged, promoteStaged, shutdown }
}
