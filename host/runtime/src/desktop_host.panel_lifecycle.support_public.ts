import { randomUUID } from "node:crypto"
import type { createExtensionCatalog, ExtensionSpec } from "./extension_catalog.owner.js"
import type { DesktopRequest, Result } from "@hh/desktop-protocol/types"
import type { DesktopPanelMount } from "./desktop_host.panel_lifecycle.contract.js";


type InstancePanel<Handle> = {
  id: string
  extensionId: string
  repositoryPath: string
  handle: Handle
  assetUrl: string
  script: string
  style: string
  switchLifecycle: "retain" | "dispose"
}
export type DesktopPanel<Handle = unknown> = InstancePanel<Handle>

export type { DesktopPanelMount } from "./desktop_host.panel_lifecycle.contract.js";

export type DesktopPanelLifecycleDependencies<Handle> = {
  extensionCatalog: ReturnType<typeof createExtensionCatalog>
  resolveExtension: (spec: ExtensionSpec) => Promise<Handle>
  invoke: (handle: Handle, name: string, input: Record<string, unknown>) => Promise<unknown>
  sendChat: (request: DesktopRequest) => Promise<Result>
  getChatUrl: () => string
  normalizeError: (cause: unknown, operation: string) => unknown
  protocol: {
    error(operation: string, message: string, data?: unknown[]): unknown
  }
  canReuseExtensionPanel: (
    panel: { extensionId: string; repositoryPath: string } | null,
    spec: { id: string; capability: string },
    repositoryPath?: string,
  ) => boolean
}

/**
 * Sole owner of the Host's active panel, parked panels, switch revisions,
 * and queued panel teardown.
 *
 * The caller owns renderer IPC authorization and extension installation.
 */
export function createDesktopPanelLifecycle<Handle>({
  extensionCatalog, resolveExtension, invoke, sendChat, getChatUrl, canReuseExtensionPanel,
  normalizeError, protocol,
}: DesktopPanelLifecycleDependencies<Handle>) {
  type DesktopPanel = InstancePanel<Handle>
  const error = (operation: string, message: string, data?: unknown[]) =>
    protocol.error(operation, message, data)
  const object = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value)
  let panel: DesktopPanel | null = null
  const retainedPanels = new Map<string, DesktopPanel>()
  let panelGeneration = 0
  let panelSwitchRevision = 0
  let teardown: Promise<void> = Promise.resolve()

  function releaseView(): DesktopPanel | null {
    const current = panel
    panel = null
    return current
  }

  async function closeExtension(retain = false): Promise<void> {
    const previous = releaseView()
    if (previous) {
      if (retain)
        retainedPanels.set(previous.extensionId, previous)
      else teardown = teardown.catch(() => undefined).then(async () => {
        await invoke(previous.handle, "close", { instanceId: previous.id })
        return undefined
      })
    }
    await teardown
  }

  async function closeRetainedExtension(extensionId: string): Promise<void> {
    const retained = retainedPanels.get(extensionId)
    if (!retained) return
    retainedPanels.delete(extensionId)
    await invoke(retained.handle, "close", { instanceId: retained.id })
  }

  async function close(extensionId: string): Promise<void> {
    if (panel?.extensionId === extensionId) await closeExtension()
    await closeRetainedExtension(extensionId)
  }

  async function closeAll(): Promise<void> {
    await closeExtension()
    for (const id of [...retainedPanels.keys()]) await closeRetainedExtension(id)
  }

  /** Invalidate pending opens synchronously when the renderer navigates. */
  function resetForNavigation(): Promise<void> {
    ++panelGeneration
    panelSwitchRevision = 0
    return closeAll()
  }

  function setLifecycle(extensionId: unknown, switchLifecycle: unknown): void {
    if (typeof extensionId !== "string" ||
      switchLifecycle !== "retain" && switchLifecycle !== "dispose" ||
      panel?.extensionId !== extensionId)
      throw error("extension_lifecycle", "Unowned lifecycle registration")
    panel.switchLifecycle = switchLifecycle
  }

  function reusedMount(current: DesktopPanel): DesktopPanelMount {
    return { instanceId: current.id, extensionId: current.extensionId, reused: true,
      assetUrl: current.assetUrl, script: current.script, style: current.style }
  }

  async function repositoryContext(conversationId: string, draftRepositoryPath?: string): Promise<string> {
    if (conversationId) {
      const result = await sendChat({ method: "panel_context", conversationId })
      if (result.error !== null) throw result.error
      if (!object(result.value) || typeof result.value.repositoryPath !== "string" || !result.value.repositoryPath)
        throw error("extension_context", "Chat Workspace returned invalid extension repository")
      return result.value.repositoryPath
    }
    // A draft has no conversation link yet. Verify membership against the
    // existing Workspace catalog rather than creating an artificial chat.
    if (!draftRepositoryPath) throw error("extension_context", "Missing repository selection")
    const result = await sendChat({ method: "bootstrap" })
    if (result.error !== null) throw result.error
    if (!object(result.value) || !Array.isArray(result.value.repositoryPaths))
      throw error("extension_context", "Invalid Workspace repository catalog")
    const path = result.value.repositoryPaths.find(value => value === draftRepositoryPath)
    if (typeof path !== "string") throw error("extension_context", "Draft repository is not registered")
    return path
  }

  async function openExtension(extensionId: string, conversationId: string,
    revision: number, draftRepositoryPath?: string): Promise<DesktopPanelMount> {
    const generation = panelGeneration
    const assertCurrent = () => {
      if (generation !== panelGeneration || revision !== panelSwitchRevision)
        throw error("extension_open", "Extension switch was superseded")
    }
    assertCurrent()
    const spec = await (await extensionCatalog).requireInstalled(extensionId)
    if (spec.view !== "right.panel")
      throw error("extension_open", "Host has no declared outlet for extension view", [
        { extensionId, view: spec.view },
      ])
    // Model setup panels can remain mounted across conversations.
    const current = panel
    if (!current && retainedPanels.has(extensionId)) {
      assertCurrent()
      const retained = retainedPanels.get(extensionId)!
      retainedPanels.delete(extensionId)
      panel = retained
      return reusedMount(retained)
    }
    if (current?.extensionId === extensionId)
      return reusedMount(current)
    if (current && canReuseExtensionPanel(current, spec))
      return reusedMount(current)
    const repositoryPath = await repositoryContext(conversationId, draftRepositoryPath)
    assertCurrent()
    // clear and open race while Chat Workspace resolves the repository.
    if (!panel && retainedPanels.has(extensionId)) {
      const retained = retainedPanels.get(extensionId)!
      retainedPanels.delete(extensionId)
      panel = retained
      return reusedMount(retained)
    }
    const existing = panel
    if (existing && canReuseExtensionPanel(existing, spec, repositoryPath))
      return reusedMount(existing)
    if (panel) throw error("extension_open", "Clear the previous Host panel before opening another")
    if (!spec.script || !spec.style)
      throw error("extension_open", "Panel extension lacks UI assets")
    const handle = await resolveExtension(spec)
    assertCurrent()
    const descriptor = await invoke(handle, "describe", {})
    if (!object(descriptor) || descriptor.pluginId !== extensionId ||
      typeof descriptor.entry !== "string" || !/^[a-zA-Z0-9_-]+\.html$/.test(descriptor.entry))
      throw error("extension_open", "Extension supplied incompatible descriptor")
    const id = randomUUID()
    const opened = await invoke(handle, "open", {
      instanceId: id, repositoryPath,
      rendererOrigin: new URL(getChatUrl()).origin,
    })
    try {
      assertCurrent()
      if (!object(opened) || opened.ready !== true || typeof opened.url !== "string")
        throw error("extension_open", "Extension did not return a mount URL")
      const mount = new URL(opened.url)
      if (mount.protocol !== "http:" || mount.hostname !== "127.0.0.1" ||
        !mount.port || mount.username || mount.password)
        throw error("extension_open", "Extension supplied an unsafe mount URL")
      panel = { id, extensionId, repositoryPath, handle,
        assetUrl: opened.url, script: spec.script, style: spec.style,
        switchLifecycle: spec.startup === "retain" ? "retain" : "dispose" }
      return { instanceId: id, extensionId, reused: false,
        assetUrl: opened.url, script: spec.script, style: spec.style }
    } catch (cause) {
      if (panel?.id === id) releaseView()
      try { await invoke(handle, "close", { instanceId: id }) }
      catch (cleanup) {
        throw { source: "desktop", operation: "extension_open", type: "dependency_error",
          message: "Extension mount and cleanup failed", data: [], causes: [
            normalizeError(cause, "extension_mount"),
            normalizeError(cleanup, "extension_close"),
          ] }
      }
      throw cause
    }
  }

  async function reuse(extensionId: string, conversationId: string, draftRepositoryPath?: string): Promise<boolean> {
    const spec = await (await extensionCatalog).requireInstalled(extensionId)
    if (spec.view !== "right.panel" || panel?.extensionId !== spec.id)
      return false
    if (canReuseExtensionPanel(panel, spec))
      return true
    return canReuseExtensionPanel(panel, spec, await repositoryContext(conversationId, draftRepositoryPath))
  }

  async function activateRetained(extensionId: string, revision: unknown):
    Promise<false | { reused: true; assetUrl: string }> {
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1)
      throw error("extension_retain", "Invalid panel switch revision")
    if (revision < panelSwitchRevision) return false
    const retained = retainedPanels.get(extensionId)
    if (!retained) return false
    // Keep the parked instance mounted; an old disposable view still closes.
    panelSwitchRevision = revision
    await closeExtension(true)
    if (revision !== panelSwitchRevision) return false
    retainedPanels.delete(extensionId)
    panel = retained
    return { reused: true, assetUrl: retained.assetUrl }
  }

  async function clear(revision: unknown): Promise<true> {
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1)
      throw error("extension_clear", "Invalid panel switch revision")
    if (revision < panelSwitchRevision) return true
    panelSwitchRevision = revision
    await closeExtension(true)
    return true
  }

  return {
    getPanel: (): DesktopPanel | null => panel,
    getRetainedExtensionIds: (): string[] => [...retainedPanels.keys()],
    closeExtension,
    closeRetainedExtension,
    close,
    closeAll,
    resetForNavigation,
    setLifecycle,
    openExtension,
    reuse,
    activateRetained,
    clear,
  }
}
