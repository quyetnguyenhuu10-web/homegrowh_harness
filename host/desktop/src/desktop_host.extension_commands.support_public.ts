import { ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from "electron"
import { isAbsolute } from "node:path"
import type { createExtensionCatalog, ExtensionSpec } from "./extension_catalog.owner.js"
import type { DesktopRequest, Result } from "@hh/desktop-protocol/types"
import { uninstallExtensionTransaction } from "./extension_uninstall.owner.js"

/** Renderer-issued extension management IPC. The Host authenticates the sender.
 * Panel instance ownership remains with the panel lifecycle owner; no duplicated state.
 */
export function registerDesktopExtensionCommands(deps: {
  protocol: {
    error(operation: string, message: string, data?: unknown[]): unknown
    object(value: unknown): value is Record<string, unknown>
  }
  sender: (event: IpcMainEvent | IpcMainInvokeEvent) => void
  extensionCatalog: ReturnType<typeof createExtensionCatalog>
  validateExtensionInstall: (spec: ExtensionSpec) => Promise<void>
  registerExtensionCapabilities: (spec: ExtensionSpec) => Promise<void>
  releaseExtensionCapabilities: (spec: ExtensionSpec) => Promise<void>
  releaseExtension: (id: string) => Promise<void>
  uninstallExtension: (spec: ExtensionSpec) => Promise<unknown>
  panelLifecycle: {
    close(id: string): Promise<void>
    reuse(extensionId: string, conversationId: string, draftRepositoryPath?: string): Promise<boolean>
    activateRetained(extensionId: string, revision: unknown): Promise<false | { reused: true; assetUrl: string }>
    clear(revision: unknown): Promise<true>
    openExtension(extensionId: string, conversationId: string, revision: number, draftRepositoryPath?: string): Promise<{
      instanceId: string; extensionId: string; reused: boolean; assetUrl: string; script: string; style: string
    }>
  }
  sendChat: (request: DesktopRequest) => Promise<Result>
  resultError: (cause: unknown, operation: string) => Result
}): void {
  const { sender, extensionCatalog, panelLifecycle, sendChat, resultError } = deps
  const { error, object } = deps.protocol
  const extensionPackage = { validateExtensionInstall: deps.validateExtensionInstall }
  const extensionRuntime = { releaseExtension: deps.releaseExtension }
  ipcMain.handle("desktop:extension-command", async (event, request: unknown): Promise<Result> => {
    try {
      sender(event)
      if (!object(request) || typeof request.method !== "string")
        throw error("extension_command", "Invalid extension request")
      if (request.method === "list") return { value: await (await extensionCatalog).list(), error: null }
      if (typeof request.extensionId !== "string" ||
        !/^[a-z][a-z0-9-]*$/.test(request.extensionId))
        throw error("extension_command", "Invalid extension identity")
      if (request.method === "vendor_conversation") {
        const spec = await (await extensionCatalog).requireInstalled(request.extensionId)
        if (!spec.requestedApis?.includes("chat_workspace.conversations") || spec.view !== "right.panel")
          throw error("vendor_conversation", "Extension has not requested the conversation capability")
        if (request.action === "repositories") return sendChat({ method: "vendor_conversation", action: "repositories", extensionId: spec.id })
        if (request.action === "query") {
          if (request.repositoryPath !== undefined && (typeof request.repositoryPath !== "string" || !isAbsolute(request.repositoryPath)))
            throw error("vendor_conversation", "Invalid query repository path")
          return sendChat({ method: "vendor_conversation", action: "query", extensionId: spec.id,
            ...(typeof request.repositoryPath === "string" ? { repositoryPath: request.repositoryPath } : {}) })
        }
        if (request.action === "create" || request.action === "list") {
          if (typeof request.repositoryPath !== "string" || !request.repositoryPath.trim() || !isAbsolute(request.repositoryPath))
            throw error("vendor_conversation", "Repository path is required")
          return sendChat({ method: "vendor_conversation", action: request.action,
            extensionId: spec.id, repositoryPath: request.repositoryPath })
        }
        if (request.action !== "authorize" || typeof request.conversationId !== "string" || !request.conversationId)
          throw error("vendor_conversation", "Invalid conversation operation")
        return sendChat({ method: "vendor_conversation", action: "authorize", extensionId: spec.id,
          conversationId: request.conversationId })
      }
      if (request.method === "install") {
        const catalog = await extensionCatalog
        const spec = (await catalog.list()).find(item => item.id === request.extensionId)
        if (!spec) throw error("extension_install", "Extension is not declared", [
          { extensionId: request.extensionId },
        ])
        try {
          await extensionPackage.validateExtensionInstall(spec)
          await deps.registerExtensionCapabilities(spec)
          await catalog.install(request.extensionId)
        } catch (cause) {
          // A failed first-time install must not leave a resident process.
          if (!spec.installed) await extensionRuntime.releaseExtension(spec.id)
          throw cause
        }
        return { value: { entries: await catalog.list(), message: `Đã cài đặt ${spec.name}` }, error: null }
      }
      if (request.method === "uninstall") {
        const catalog = await extensionCatalog
        const spec = await catalog.requireInstalled(request.extensionId)
        const acknowledged = await uninstallExtensionTransaction(spec.id, {
          closePanel: () => panelLifecycle.close(spec.id),
          invokePlugin: () => deps.uninstallExtension(spec),
          releaseCapabilities: () => deps.releaseExtensionCapabilities(spec),
          commitUninstall: () => catalog.uninstall(spec.id),
          releaseRuntime: () => extensionRuntime.releaseExtension(spec.id),
        })
        return { value: { entries: await catalog.list(),
          message: acknowledged.message || `Đã gỡ ${spec.name}` }, error: null }
      }
      if (request.method === "refresh_models") {
        const spec = await (await extensionCatalog).requireInstalled(request.extensionId)
        if (spec.capability !== "models.register"
          || !spec.requestedApis?.includes("chat_workspace.models.refresh"))
          throw error("extension_models", "Extension cannot request model refresh")
        await deps.registerExtensionCapabilities(spec)
        const result = await sendChat({ method: "models_refresh" })
        if (result.error) throw result.error
        return result
      }
      const draft = typeof request.draftRepositoryPath === "string" && isAbsolute(request.draftRepositoryPath)
        ? request.draftRepositoryPath : undefined
      const validContext = typeof request.conversationId === "string" && (request.conversationId
        ? request.draftRepositoryPath === undefined : draft !== undefined)
      if (request.method === "reuse" && validContext)
        return { value: await panelLifecycle.reuse(request.extensionId, request.conversationId as string, draft), error: null }
      if (request.method === "activate_retained")
        return { value: await panelLifecycle.activateRetained(request.extensionId, request.revision), error: null }
      if (request.method === "close") {
        await panelLifecycle.close(request.extensionId)
        return { value: true, error: null }
      }
      if (request.method === "clear")
        return { value: await panelLifecycle.clear(request.revision), error: null }
      if (request.method === "open" && validContext && typeof request.revision === "number" &&
        Number.isSafeInteger(request.revision) && request.revision > 0)
        return { value: await panelLifecycle.openExtension(
          request.extensionId, request.conversationId as string, request.revision, draft), error: null }
      throw error("extension_command", "Unsupported extension command")
    } catch (cause) { return resultError(cause, "extension_command") }
  })
}
