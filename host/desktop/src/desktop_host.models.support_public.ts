import type { PluginHandle } from "../../../package/plugin/src/plugin.js"
import type { createExtensionCatalog, ExtensionSpec } from "./extension_catalog.owner.js"
import { error, object, type DesktopRequest, type Result } from "./desktop_protocol.public.js"

/** Host-owned registration authority: extension models never write directly to Workspace. */
export function createDesktopModelRegistrationSupport(deps: {
  extensionCatalog: ReturnType<typeof createExtensionCatalog>
  resolveExtension: (spec: ExtensionSpec) => Promise<PluginHandle>
  invoke: (plugin: PluginHandle, name: string, input: Record<string, unknown>) => Promise<unknown>
  sendChat: (request: DesktopRequest) => Promise<Result>
}) {
  const { extensionCatalog, resolveExtension, invoke, sendChat } = deps
  async function modelsFromExtension(spec: ExtensionSpec, stagedHandle?: PluginHandle) {
    if (spec.capability !== "models.register" || !spec.requestedApis?.includes("chat_workspace.models.register"))
      throw error("extension_models", "Extension does not own the models.register API")
    const handle = stagedHandle ?? await resolveExtension(spec)
    const envelope: unknown = await invoke(handle, "extension_models", {})
    if (!object(envelope) || envelope.error !== null || !Array.isArray(envelope.value)
      || !envelope.value.length || envelope.value.length > 32)
      throw error("extension_models", "Provider returned an invalid model array")
    return envelope.value
  }
  async function registerOwnedModels(spec: ExtensionSpec, stagedHandle?: PluginHandle) {
    const models = await modelsFromExtension(spec, stagedHandle)
    const registered = await sendChat({ method: "models_register",
      extensionId: spec.id, prefixes: spec.modelPrefixes, models } as DesktopRequest)
    if (registered.error) throw registered.error
  }
  /** Startup reconstructs volatile model ownership from installed extensions.
   * Extension and Chat Workspace still communicate ONLY via Host-mediated APIs. */
  async function restoreExtensionModels() {
    const entries = await (await extensionCatalog).list()
    const reserved = await sendChat({ method: "models_reserve",
      namespaces: entries.filter(item => item.capability === "models.register").map(item =>
        ({ extensionId: item.id, prefixes: item.modelPrefixes ?? [] })) })
    if (reserved.error) throw reserved.error
    for (const spec of entries) if (spec.capability === "models.register" && spec.installed)
      await registerOwnedModels(spec)
  }
  return { registerOwnedModels, restoreExtensionModels }
}
