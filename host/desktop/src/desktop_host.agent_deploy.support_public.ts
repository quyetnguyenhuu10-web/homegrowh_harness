import { stat } from "node:fs/promises"
import { resolve } from "node:path"
import type { createExtensionCatalog, ExtensionSpec } from "./extension_catalog.owner.js"
import type { AgentExtensionCommand } from "./extension_agent_control.owner.contract.js";
import type { Result } from "@hh/desktop-protocol/types"

/** Operations supplied by the Host's extension owners. The agent deploy
 * workflow does not own their catalogs, installed processes or mounted views. */
export type DesktopAgentDeployDependencies<StagedHandle = unknown> = {
  root: string
  catalog: ReturnType<typeof createExtensionCatalog>
  extensionRuntime: {
    stageExtension: (spec: ExtensionSpec) => Promise<StagedHandle>
    promoteStaged: (extensionId: string) => Promise<void>
    discardStaged: (extensionId: string) => Promise<void>
  }
  extensionPackage: {
    readGeneratedExtension: (id: string, checkAssets?: boolean) => Promise<{
      spec: ExtensionSpec
      toml: string
    }>
    buildExtensionPackage: (extensionId: string, packageName: string) => Promise<void>
    validateExtensionInstall: (spec: ExtensionSpec, stagedHandle?: StagedHandle) => Promise<void>
  }
  registerOwnedModels: (spec: ExtensionSpec, stagedHandle?: StagedHandle) => Promise<void>
  getPanel: () => { extensionId: string } | null
  closeExtension: () => Promise<void>
  closeRetainedExtension: (extensionId: string) => Promise<void>
  notifyRenderer: (
    method: "refresh" | "open" | "reload",
    extensionId?: string,
    conversationId?: string,
  ) => Promise<unknown>
  resultError: (cause: unknown, operation: string) => Result
  protocol: {
    error(operation: string, message: string, data?: unknown[]): unknown
  }
}

/** Serializes agent-initiated mutations while keeping read-only list requests
 * independent. A staged install only takes over the live extension after
 * validation and model registration have completed. */
export function createDesktopAgentDeploySupport<StagedHandle>({
  root, catalog: extensionCatalog, extensionRuntime, extensionPackage,
  registerOwnedModels, getPanel, closeExtension, closeRetainedExtension,
  notifyRenderer, resultError, protocol,
}: DesktopAgentDeployDependencies<StagedHandle>) {
  const error = (operation: string, message: string, data?: unknown[]) =>
    protocol.error(operation, message, data)
  async function performAgentExtensionCommand(command: AgentExtensionCommand): Promise<Result> {
    try {
      const catalog = await extensionCatalog
      if (command.method === "list") return { value: await catalog.list(), error: null }
      if (command.method === "deploy") {
        const previous = (await catalog.list()).find(item => item.id === command.extensionId)
        const dynamicDeclaration = resolve(root, "plugins", command.extensionId, "extension.toml")
        const generated = !await catalog.isShipped(command.extensionId) &&
          ((await stat(dynamicDeclaration).catch(() => null))?.isFile() ?? false)
        if (!previous && !generated)
          throw error("extension_deploy", "Extension package declaration is missing",
            [{ extensionId: command.extensionId }])
        const draft = generated ? await extensionPackage.readGeneratedExtension(command.extensionId, false) : null
        const spec = draft?.spec ?? previous!
        await extensionPackage.buildExtensionPackage(spec.id, spec.directory ?? spec.id)
        const published = generated ? await extensionPackage.readGeneratedExtension(command.extensionId) : null
        if (published && previous && previous.id === published.spec.id &&
          previous.directory !== published.spec.directory && previous.directory !== undefined)
          throw error("extension_deploy", "Published extension changed its installed package directory")
        const next = published?.spec ?? spec
        if (!command.install) {
          // Publish-only never evicts or restarts a running installed revision.
          if (published) await catalog.publish(command.extensionId, published.toml)
          await notifyRenderer("refresh", next.id)
          return { value: { extensionId: next.id, published: true,
            installed: previous?.installed === true, entries: await catalog.list() }, error: null }
        }
        // Build and validate a separate candidate while the prior installed
        // backend and its panels remain live. Failure leaves it untouched.
        const candidate = await extensionRuntime.stageExtension(next)
        try {
          await extensionPackage.validateExtensionInstall(next, candidate)
          if (next.capability === "models.register")
            await registerOwnedModels(next, candidate)
          if (published) await catalog.publish(command.extensionId, published.toml)
          if (getPanel()?.extensionId === next.id) await closeExtension()
          await closeRetainedExtension(next.id)
          await extensionRuntime.promoteStaged(next.id)
          await catalog.install(command.extensionId)
        } finally {
          await extensionRuntime.discardStaged(next.id)
        }
        await notifyRenderer(previous?.installed ? "reload" : "refresh", next.id)
        return { value: { extensionId: command.extensionId, published: true,
          installed: true, entries: await catalog.list() }, error: null }
      }
      const spec = await catalog.requireInstalled(command.extensionId)
      if (spec.view !== "right.panel")
        throw error("extension_open", "Extension does not have a panel to activate", [{ id: spec.id }])
      await notifyRenderer("open", spec.id, command.conversationId)
      return { value: { extensionId: spec.id, opened: true }, error: null }
    } catch (cause) { return resultError(cause, "extension_agent_control") }
  }

  let agentExtensionQueue: Promise<unknown> = Promise.resolve()
  function handleAgentExtensionCommand(command: AgentExtensionCommand): Promise<Result> {
    if (command.method === "list") return performAgentExtensionCommand(command)
    // A model may issue multiple tools in one batch. Mutations must not race
    // the Host's single panel owner, backend lifetime or catalog publication.
    const operation = agentExtensionQueue.catch(() => undefined)
      .then(() => performAgentExtensionCommand(command))
    agentExtensionQueue = operation.then(() => undefined)
    return operation
  }

  return { handleAgentExtensionCommand }
}
