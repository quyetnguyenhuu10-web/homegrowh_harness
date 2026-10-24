import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from "electron"
import type { createExtensionCatalog, ExtensionSpec } from "./extension_catalog.owner.js"
import { error, object, type DesktopRequest, type Result } from "./desktop_protocol.public.js"

/** Renderer-issued extension management IPC. The Host authenticates the sender.
 * Panel instance ownership remains with the panel lifecycle owner; no duplicated state.
 */
export function registerDesktopExtensionCommands(deps: {
  sender: (event: IpcMainEvent | IpcMainInvokeEvent) => void
  extensionCatalog: ReturnType<typeof createExtensionCatalog>
  validateExtensionInstall: (spec: ExtensionSpec) => Promise<void>
  registerOwnedModels: (spec: ExtensionSpec) => Promise<void>
  releaseExtension: (id: string) => Promise<void>
  panelLifecycle: {
    close(id: string): Promise<void>
    reuse(extensionId: string, conversationId: string): Promise<boolean>
    activateRetained(extensionId: string, revision: unknown): Promise<false | { reused: true; assetUrl: string }>
    clear(revision: unknown): Promise<true>
    openExtension(extensionId: string, conversationId: string, revision: number): Promise<{
      instanceId: string; extensionId: string; reused: boolean; assetUrl: string; script: string; style: string
    }>
  }
  sendChat: (request: DesktopRequest) => Promise<Result>
  resultError: (cause: unknown, operation: string) => Result
}): void {
  const { sender, extensionCatalog, panelLifecycle, sendChat, resultError } = deps
  const extensionPackage = { validateExtensionInstall: deps.validateExtensionInstall }
  const extensionRuntime = { releaseExtension: deps.releaseExtension }
  const extensionModels = { registerOwnedModels: deps.registerOwnedModels }
  ipcMain.handle("desktop:extension-command", async (event, request: unknown): Promise<Result> => {
    try {
      sender(event)
      if (!object(request) || typeof request.method !== "string")
        throw error("extension_command", "Invalid extension request")
      if (request.method === "list") return { value: await (await extensionCatalog).list(), error: null }
      if (typeof request.extensionId !== "string" ||
        !/^[a-z][a-z0-9-]*$/.test(request.extensionId))
        throw error("extension_command", "Invalid extension identity")
      if (request.method === "install") {
        const catalog = await extensionCatalog
        const spec = (await catalog.list()).find(item => item.id === request.extensionId)
        if (!spec) throw error("extension_install", "Extension is not declared", [
          { extensionId: request.extensionId },
        ])
        try {
          await extensionPackage.validateExtensionInstall(spec)
          if (spec.capability === "models.register") {
            // Declarative manifest -> Host authorization -> Chat Workspace.
            await extensionModels.registerOwnedModels(spec)
          }
          await catalog.install(request.extensionId)
        } catch (cause) {
          // A failed first-time install must not leave a resident process.
          if (!spec.installed) await extensionRuntime.releaseExtension(spec.id)
          throw cause
        }
        return { value: await catalog.list(), error: null }
      }
      if (request.method === "uninstall") {
        const catalog = await extensionCatalog
        const spec = await catalog.requireInstalled(request.extensionId)
        await panelLifecycle.close(request.extensionId)
        if (spec.capability === "models.register") {
          const result = await sendChat({ method: "models_unregister", extensionId: spec.id })
          if (result.error) throw result.error
        }
        await catalog.uninstall(request.extensionId)
        await extensionRuntime.releaseExtension(request.extensionId)
        return { value: await catalog.list(), error: null }
      }
      if (request.method === "refresh_models") {
        const spec = await (await extensionCatalog).requireInstalled(request.extensionId)
        if (spec.capability !== "models.register"
          || !spec.requestedApis?.includes("chat_workspace.models.refresh"))
          throw error("extension_models", "Extension cannot request model refresh")
        await extensionModels.registerOwnedModels(spec)
        const result = await sendChat({ method: "models_refresh" })
        if (result.error) throw result.error
        return result
      }
      if (request.method === "reuse" && typeof request.conversationId === "string" &&
        request.conversationId)
        return { value: await panelLifecycle.reuse(request.extensionId, request.conversationId), error: null }
      if (request.method === "activate_retained")
        return { value: await panelLifecycle.activateRetained(request.extensionId, request.revision), error: null }
      if (request.method === "close") {
        await panelLifecycle.close(request.extensionId)
        return { value: true, error: null }
      }
      if (request.method === "clear")
        return { value: await panelLifecycle.clear(request.revision), error: null }
      if (request.method === "open" && typeof request.conversationId === "string" &&
        request.conversationId && typeof request.revision === "number" &&
        Number.isSafeInteger(request.revision) && request.revision > 0)
        return { value: await panelLifecycle.openExtension(
          request.extensionId, request.conversationId, request.revision), error: null }
      throw error("extension_command", "Unsupported extension command")
    } catch (cause) { return resultError(cause, "extension_command") }
  })
}
