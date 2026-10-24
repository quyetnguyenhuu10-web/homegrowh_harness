import { randomUUID } from "node:crypto"
import { readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parse } from "smol-toml"
import { error, object } from "./desktop_protocol.public.js"

/** The Host owns catalog and installation records; extensions own all views.
 * No extension code is evaluated while reading the TOML.
 */
type ExtensionSpecBase = {
  id: string; name: string; version: string; description: string
  icon: string; location: string; capability: string; view: string
  directory?: string
  script?: string; style?: string
  modelPrefixes?: string[]
  requestedApis?: string[]
}
export type ExtensionSpec = ExtensionSpecBase & (
  | { logicMode: "embedded"; processEntry?: never; processOrder?: never }
  | { logicMode: "process"; processEntry: string; processOrder: "serial" | "parallel" }
)
/** Public extension.toml contract: namespace + capability, no model data. */
export type ExtensionEntry = ExtensionSpec & { installed: boolean }
const validId = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z][a-z0-9-]*$/.test(value)
const required = (record: Record<string, unknown>, key: string): string => {
  const value = record[key]
  if (typeof value !== "string" || !value.trim())
    throw error("extensions_catalog", "Invalid extension field", [{ key }])
  return value
}
/** POSIX path under the extension package; never accept rooted paths or traversal. */
const validProcessEntry = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length > 240 ||
    !/\.(?:mjs|cjs|js)$/.test(value)) return false
  return value.split("/").every(segment => segment.length > 0 && segment.length <= 128 &&
    !segment.endsWith(".") && /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(segment) &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(segment))
}
export async function createExtensionCatalog(configPath: string, profile: string) {
  const stateFile = join(profile, "extensions-installed.json")
  const publishedFile = join(profile, "extensions-published.json")
  type Published = { id: string; toml: string }
  let installed = new Set<string>()
  const readInstalled = async () => {
    let text: string
    try { text = await readFile(stateFile, "utf8") }
    catch (cause) {
      if (object(cause) && cause.code === "ENOENT") return new Set<string>()
      throw cause
    }
    const parsed: unknown = JSON.parse(text)
    if (!object(parsed) || parsed.version !== 1 ||
      !Array.isArray(parsed.installed) || !parsed.installed.every(validId) ||
      new Set(parsed.installed).size !== parsed.installed.length)
      throw error("extensions_catalog", "Invalid installed extension state", [{ stateFile }])
    return new Set<string>(parsed.installed)
  }
  installed = await readInstalled()
  const parseSpecs = (toml: string): ExtensionSpec[] => {
    const document = parse(toml)
    if (document.version !== 1 || !Array.isArray(document.extension))
      throw error("extensions_catalog", "extension.toml must define version 1 and [[extension]]")
    const seen = new Set<string>()
    return document.extension.map((entry: unknown) => {
      if (!object(entry)) throw error("extensions_catalog", "Invalid extension entry")
      const id = required(entry, "id")
      if (!validId(id) || seen.has(id))
        throw error("extensions_catalog", "Duplicate or invalid extension ID", [{ id }])
      seen.add(id)
      const logicMode = entry.logic
      if (logicMode !== "embedded" && logicMode !== "process")
        throw error("extensions_catalog", "Extension must declare logic as embedded or process", [{ id, logic: logicMode }])
      if (logicMode === "process" && !validProcessEntry(entry.process_entry))
        throw error("extensions_catalog", "Process extension requires a safe relative process_entry", [{ id }])
      if (logicMode === "process" && entry.process_order !== "serial" && entry.process_order !== "parallel")
        throw error("extensions_catalog", "Process extension requires process_order as serial or parallel", [{ id }])
      if (logicMode === "embedded" &&
        (Object.hasOwn(entry, "process_entry") || Object.hasOwn(entry, "process_order")))
        throw error("extensions_catalog", "Embedded extension cannot declare process_entry or process_order", [{ id }])
      const view = required(entry, "view")
      if (view !== "right.panel" && view !== "service.models")
        throw error("extensions_catalog", "Unknown extension view", [{ id, view }])
      const modelService = required(entry, "capability") === "models.register"
      const prefixes: string[] | undefined = modelService ? (() => {
        if (!Array.isArray(entry.model_prefixes) || !entry.model_prefixes.length
          || entry.model_prefixes.length > 16 || !entry.model_prefixes.every(prefix =>
            typeof prefix === "string" && /^[a-z0-9-]+\/$/.test(prefix))
          || new Set(entry.model_prefixes).size !== entry.model_prefixes.length)
          throw error("extensions_catalog", "Model provider needs unique model namespace prefixes", [{ id }])
        return [...entry.model_prefixes] as string[]
      })() : undefined
      if (view === "service.models" && !modelService)
        throw error("extensions_catalog", "Model service requires models.register capability", [{ id }])
      const requested: unknown = entry.requested_apis
      if (modelService && (!Array.isArray(requested)
        || requested.length !== 2
        || new Set(requested).size !== 2
        || !["chat_workspace.models.register", "chat_workspace.models.refresh"]
          .every(name => requested.includes(name))))
        throw error("extensions_catalog", "Model extension must request approved Chat Workspace APIs", [{ id }])
      const baseSpec: ExtensionSpecBase = { id, name: required(entry, "name"), version: required(entry, "version"),
        description: required(entry, "description"), icon: required(entry, "icon"),
        location: required(entry, "location"), capability: required(entry, "capability"),
        view,
        ...(typeof entry.directory === "string" ? { directory: entry.directory } : {}),
        ...(view === "right.panel" ? { script: required(entry, "script"), style: required(entry, "style") } : {}),
        ...(prefixes && Array.isArray(requested) ? { modelPrefixes: prefixes,
          requestedApis: requested.filter((name: unknown): name is string => typeof name === "string") } : {}) }
      const spec: ExtensionSpec = logicMode === "process"
        ? { ...baseSpec, logicMode, processEntry: entry.process_entry as string,
          processOrder: entry.process_order as "serial" | "parallel" }
        : { ...baseSpec, logicMode }
      for (const [key, value] of [["script", spec.script], ["style", spec.style]] as const)
        if (value !== undefined)
        if (!/^[a-zA-Z0-9_-]+\.(?:js|css)$/.test(value))
          throw error("extensions_catalog", "Invalid extension asset", [{ id, key, value }])
      if (spec.directory !== undefined && !/^[a-z][a-z0-9_-]*$/.test(spec.directory))
        throw error("extensions_catalog", "Extension directory must be a plugin package name", [{ id }])
      if (!/^[a-z][a-z0-9.-]+$/.test(spec.view) || !/^[a-z][a-z0-9.-]+$/.test(spec.capability))
        throw error("extensions_catalog", "Invalid extension placement or capability", [{ id }])
      return spec
    })
  }
  const readPublished = async (): Promise<Published[]> => {
    let serialized: string
    try { serialized = await readFile(publishedFile, "utf8") }
    catch (cause) {
      if (object(cause) && cause.code === "ENOENT") return []
      throw cause
    }
    const state: unknown = JSON.parse(serialized)
    if (!object(state) || state.version !== 1 || !Array.isArray(state.extensions)
      || !state.extensions.every((item: unknown) => object(item) && validId(item.id)
        && typeof item.toml === "string" && item.toml.length <= 32768)
      || new Set(state.extensions.map((item: Published) => item.id)).size !== state.extensions.length)
      throw error("extensions_catalog", "Invalid published extension store")
    return state.extensions as Published[]
  }
  const load = async (): Promise<ExtensionSpec[]> => {
    const shipped = parseSpecs(await readFile(configPath, "utf8"))
    const seen = new Set(shipped.map(item => item.id))
    const published = await readPublished()
    for (const item of published) {
      const specs = parseSpecs(item.toml)
      if (specs.length !== 1 || specs[0].id !== item.id || seen.has(item.id)
        || specs[0].directory !== undefined && specs[0].directory !== item.id)
        throw error("extensions_catalog", "Invalid published extension declaration", [{ id: item.id }])
      seen.add(item.id)
      shipped.push(specs[0])
    }
    return shipped
  }
  let writes: Promise<void> = Promise.resolve()
  const save = (next: Set<string>) => {
    const pending = writes.then(async () => {
      const temporary = join(profile, ".extensions-installed." + randomUUID() + ".tmp")
      try {
        await writeFile(temporary, JSON.stringify({ version: 1, installed: [...next].sort() }, null, 2) + "\n",
          { encoding: "utf8", flag: "wx" })
        await rename(temporary, stateFile)
      } catch (cause) {
        await rm(temporary, { force: true })
        throw cause
      }
      installed = next
    })
    writes = pending.catch(() => undefined)
    return pending
  }
  const requireSpec = async (id: string) => {
    const spec = (await load()).find(item => item.id === id)
    if (!spec) throw error("extensions_catalog", "Extension is not declared", [{ id }])
    return spec
  }
  const previewPublication = (id: string, toml: string): ExtensionSpec => {
    if (!validId(id) || typeof toml !== "string" || toml.length > 32768)
      throw error("extensions_catalog", "Invalid publication request", [{ id }])
    const specs = parseSpecs(toml)
    if (specs.length !== 1 || specs[0].id !== id ||
      specs[0].directory !== undefined && specs[0].directory !== id)
      throw error("extensions_catalog", "Package declaration identity mismatch", [{ id }])
    return specs[0]
  }
  return {
    previewPublication,
    isShipped: async (id: string) => parseSpecs(await readFile(configPath, "utf8"))
      .some(item => item.id === id),
    list: async (): Promise<ExtensionEntry[]> => {
      await writes
      return (await load()).map(spec => ({ ...spec, installed: installed.has(spec.id) }))
    },
    requireInstalled: async (id: string) => {
      await writes
      const spec = await requireSpec(id)
      if (!installed.has(id)) throw error("extensions_catalog", "Extension is not installed", [{ id }])
      return spec
    },
    async install(id: string) {
      await requireSpec(id)
      await writes
      if (!installed.has(id)) await save(new Set([...installed, id]))
    },
    async uninstall(id: string) {
      await requireSpec(id)
      await writes
      if (installed.has(id)) {
        const next = new Set(installed)
        next.delete(id)
        await save(next)
      }
    },
    async publish(id: string, toml: string) {
      // The package descriptor is validated against precisely the same
      // grammar as shipped extensions. It may describe only its own ID.
      previewPublication(id, toml)
      const pending = writes.then(async () => {
        const shipped = parseSpecs(await readFile(configPath, "utf8"))
        if (shipped.some(spec => spec.id === id))
          throw error("extensions_catalog", "Cannot replace a shipped extension", [{ id }])
        const published = await readPublished()
        const next = [...published.filter(item => item.id !== id), { id, toml }]
          .sort((a, b) => a.id.localeCompare(b.id))
        const temporary = join(profile, ".extensions-published." + randomUUID() + ".tmp")
        try {
          await writeFile(temporary, JSON.stringify({ version: 1, extensions: next }, null, 2) + "\n",
            { encoding: "utf8", flag: "wx" })
          await rename(temporary, publishedFile)
        } catch (cause) {
          await rm(temporary, { force: true })
          throw cause
        }
      })
      writes = pending.catch(() => undefined)
      await pending
    },
  }
}
