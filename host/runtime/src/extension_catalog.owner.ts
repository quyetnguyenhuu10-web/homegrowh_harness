import { randomUUID } from "node:crypto"
import { readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { dirname, join, relative, resolve, sep } from "node:path"
import { parse } from "smol-toml"
import type { OverviewContribution, ProtocolError } from "@hh/desktop-protocol/types"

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
  overview?: OverviewContribution
  startup?: "retain"
  builtIn?: boolean
  searchFallback?: boolean
  switchLifecycle?: "retain" | "dispose"
  tabMode?: "independent"
}
export type ExtensionSpec = ExtensionSpecBase & (
  | { logicMode: "embedded"; processEntry?: never; processOrder?: never }
  | { logicMode: "process"; processEntry: string; processOrder: "serial" | "parallel" }
)
/** Public extension.toml contract: namespace + capability, no model data. */
export type ExtensionEntry = ExtensionSpec & { installed: boolean; iconUrl?: string }
const assetIcon = /^asset:([A-Za-z0-9_-][A-Za-z0-9_.-]*\.svg)$/
const validId = (value: unknown): value is string =>
  typeof value === "string" && /^[a-z][a-z0-9-]*$/.test(value)
/** POSIX path under the extension package; never accept rooted paths or traversal. */
const validProcessEntry = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length > 240 ||
    !/\.(?:mjs|cjs|js)$/.test(value)) return false
  return value.split("/").every(segment => segment.length > 0 && segment.length <= 128 &&
    !segment.endsWith(".") && /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(segment) &&
    !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(segment))
}
export async function createExtensionCatalog(configPath: string, profile: string,
  { error, object }: { error(operation: string, message: string, data?: unknown[]): ProtocolError;
    object(value: unknown): value is Record<string, unknown> }) {
  const required = (record: Record<string, unknown>, key: string): string => {
    const value = record[key]
    if (typeof value !== "string" || !value.trim())
      throw error("extensions_catalog", "Invalid extension field", [{ key }])
    return value
  }
  const pluginsRoot = resolve(dirname(configPath), "..", "plugins")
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
      if (entry.built_in !== undefined && entry.built_in !== true)
        throw error("extensions_catalog", "Invalid built_in declaration", [{ id }])
      if (entry.search_fallback !== undefined && entry.search_fallback !== true)
        throw error("extensions_catalog", "Invalid search_fallback declaration", [{ id }])
      const view = required(entry, "view")
      if (view !== "right.panel" && view !== "service.models")
        throw error("extensions_catalog", "Unknown extension view", [{ id, view }])
      if (entry.switch_lifecycle !== undefined &&
        entry.switch_lifecycle !== "retain" && entry.switch_lifecycle !== "dispose")
        throw error("extensions_catalog", "Invalid switch_lifecycle declaration", [{ id }])
      if (entry.tab_mode !== undefined && (entry.tab_mode !== "independent" || view !== "right.panel"))
        throw error("extensions_catalog", "Invalid tab_mode declaration", [{ id }])
      if (entry.search_fallback === true && view !== "right.panel")
        throw error("extensions_catalog", "Search fallback requires a right panel view", [{ id }])
      if (entry.startup !== undefined && (entry.startup !== "retain" || view !== "right.panel"))
        throw error("extensions_catalog", "Invalid startup lifecycle declaration", [{ id, startup: entry.startup }])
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
        || requested.length < 2
        || new Set(requested).size !== requested.length
        || requested.some(name => typeof name !== "string" || !["chat_workspace.models.register", "chat_workspace.models.refresh", "chat_workspace.conversations"].includes(name))
        || !["chat_workspace.models.register", "chat_workspace.models.refresh"]
          .every(name => requested.includes(name))))
        throw error("extensions_catalog", "Model extension must request approved Chat Workspace APIs", [{ id }])
      const overview = entry.overview
      const localizedLabels = object(overview) ? overview.labels : undefined
      if (overview !== undefined && (!object(overview) || overview.enabled !== true ||
        view !== "right.panel" || overview.action !== "open-extension" || overview.target !== id ||
        !["diff", "text"].includes(String(overview.summary)) ||
        typeof overview.label !== "string" || !overview.label.trim() || overview.label.length > 100 ||
        typeof overview.icon !== "string" || !/^[a-z][a-z0-9-]*$/.test(overview.icon) ||
        (localizedLabels !== undefined && (!object(localizedLabels) ||
          Object.keys(localizedLabels).some(locale => locale !== "vi" && locale !== "en") ||
          Object.values(localizedLabels).some(label => typeof label !== "string" ||
            !label.trim() || label.length > 100))) ||
        Object.keys(overview).some(key => !["enabled", "label", "labels", "icon", "summary", "action", "target"].includes(key))))
        throw error("extensions_catalog", "Invalid Overview contribution", [{ id, overview }])
      const icon = required(entry, "icon")
      if (icon.startsWith("asset:") && !assetIcon.test(icon))
        throw error("extensions_catalog", "Invalid extension icon asset", [{ id, icon }])
      const baseSpec: ExtensionSpecBase = { id, name: required(entry, "name"), version: required(entry, "version"),
        description: required(entry, "description"), icon,
        location: required(entry, "location"), capability: required(entry, "capability"),
        view,
        ...(entry.built_in === true ? { builtIn: true } : {}),
        ...(entry.search_fallback === true ? { searchFallback: true } : {}),
        ...(entry.switch_lifecycle === "retain" || entry.switch_lifecycle === "dispose"
          ? { switchLifecycle: entry.switch_lifecycle } : {}),
        ...(entry.tab_mode === "independent" ? { tabMode: "independent" as const } : {}),
        ...(entry.startup === "retain" ? { startup: "retain" as const } : {}),
        ...(overview !== undefined ? { overview: overview as OverviewContribution } : {}),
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
      if (specs.length !== 1 || specs[0].id !== item.id || seen.has(item.id) || specs[0].builtIn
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
      return undefined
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
    if (specs.length !== 1 || specs[0].id !== id || specs[0].builtIn ||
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
      return Promise.all((await load()).map(async spec => {
        const entry: ExtensionEntry = { ...spec, installed: !!spec.builtIn || installed.has(spec.id) }
        const assetName = assetIcon.exec(spec.icon)?.[1]
        if (!assetName) return entry
        // The icon is package-owned and available before the extension is built or installed.
        const rootPath = await realpath(pluginsRoot)
        const packagePath = await realpath(resolve(rootPath, spec.directory ?? spec.id))
        const packageOffset = relative(rootPath, packagePath)
        if (!packageOffset || packageOffset === ".." || packageOffset.startsWith(".." + sep))
          throw error("extensions_catalog", "Extension icon escapes plugins root", [{ id: spec.id }])
        const assetPath = await realpath(resolve(packagePath, assetName))
        if (relative(packagePath, assetPath) !== assetName)
          throw error("extensions_catalog", "Extension icon escapes its package", [{ id: spec.id }])
        if ((await stat(assetPath)).size > 32768)
          throw error("extensions_catalog", "Extension icon exceeds 32 KiB", [{ id: spec.id }])
        const svg = await readFile(assetPath)
        if (!svg.toString("utf8").includes("<svg"))
          throw error("extensions_catalog", "Extension icon is not SVG", [{ id: spec.id }])
        entry.iconUrl = "data:image/svg+xml;base64," + svg.toString("base64")
        return entry
      }))
    },
    requireInstalled: async (id: string) => {
      await writes
      const spec = await requireSpec(id)
      if (!spec.builtIn && !installed.has(id)) throw error("extensions_catalog", "Extension is not installed", [{ id }])
      return spec
    },
    async install(id: string) {
      const spec = await requireSpec(id)
      if (spec.builtIn) throw error("extensions_catalog", "Built-in extension cannot be installed", [{ id }])
      await writes
      if (!installed.has(id)) await save(new Set([...installed, id]))
    },
    async uninstall(id: string) {
      const spec = await requireSpec(id)
      if (spec.builtIn) throw error("extensions_catalog", "Built-in extension cannot be uninstalled", [{ id }])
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
        return undefined
      })
      writes = pending.catch(() => undefined)
      await pending
    },
  }
}
