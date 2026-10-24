import { randomUUID } from "node:crypto"
import { isAbsolute, resolve } from "node:path"
import { normalize_error } from "@hh/error-contract"
import type { PluginHandle } from "../../../package/plugin/src/plugin.js"
import type { createExtensionCatalog, ExtensionSpec } from "./extension_catalog.owner.js"
import { error, object, type DesktopRequest, type Result } from "./desktop_protocol.public.js"

export type DesktopPanel = {
  id: string
  extensionId: string
  repositoryPath: string
  handle: PluginHandle
  assetUrl: string
  script: string
  style: string
  switchLifecycle: "retain" | "dispose"
}

export type DesktopPanelMount = {
  instanceId: string
  extensionId: string
  reused: boolean
  assetUrl: string
  script: string
  style: string
}

export type DesktopPanelLifecycleDependencies = {
  extensionCatalog: ReturnType<typeof createExtensionCatalog>
  resolveExtension: (spec: ExtensionSpec) => Promise<PluginHandle>
  invoke: (handle: PluginHandle, name: string, input: Record<string, unknown>) => Promise<unknown>
  sendChat: (request: DesktopRequest) => Promise<Result>
  getChatUrl: () => string
  canReuseExtensionPanel: (
    panel: { extensionId: string; repositoryPath: string } | null,
    spec: { id: string; capability: string },
    repositoryPath?: string,
  ) => boolean
}

/**
 * Sole owner of the Host's active panel, parked panels, switch revisions,
 * repository handoffs, and queued panel teardown.
 *
 * The caller owns renderer IPC authorization and extension installation.
 */
export function createDesktopPanelLifecycle({
  extensionCatalog, resolveExtension, invoke, sendChat, getChatUrl, canReuseExtensionPanel,
}: DesktopPanelLifecycleDependencies) {
  let panel: DesktopPanel | null = null
  const retainedPanels = new Map<string, DesktopPanel>()
  let panelGeneration = 0
  let panelSwitchRevision = 0
  let teardown: Promise<void> = Promise.resolve()
  let activeRepositoryPath: string | null = null
  let repositoryDispatch: Promise<unknown> = Promise.resolve()

  const resultError = (cause: unknown, operation: string): Result => ({
    value: null, error: normalize_error(cause, { source: "desktop", operation }),
  })

  function releaseView(): DesktopPanel | null {
    const current = panel
    panel = null
    return current
  }

  async function closeExtension(retain = false): Promise<void> {
    const previous = releaseView()
    if (previous) {
      if (retain && previous.switchLifecycle === "retain")
        retainedPanels.set(previous.extensionId, previous)
      else teardown = teardown.catch(() => undefined).then(async () => {
        await invoke(previous.handle, "close", { instanceId: previous.id })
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

  async function openExtension(extensionId: string, conversationId: string,
    revision: number): Promise<DesktopPanelMount> {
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
    if (current?.extensionId === extensionId && current.switchLifecycle === "retain")
      return reusedMount(current)
    if (current && canReuseExtensionPanel(current, spec))
      return reusedMount(current)
    const context = await sendChat({ method: "panel_context", conversationId })
    if (context.error !== null) throw context.error
    if (!object(context.value) || typeof context.value.repositoryPath !== "string")
      throw error("extension_open", "Chat Workspace returned invalid extension repository")
    const repositoryPath = context.value.repositoryPath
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
      instanceId: id, repositoryPath: context.value.repositoryPath,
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
        assetUrl: opened.url, script: spec.script, style: spec.style, switchLifecycle: "dispose" }
      return { instanceId: id, extensionId, reused: false,
        assetUrl: opened.url, script: spec.script, style: spec.style }
    } catch (cause) {
      if (panel?.id === id) releaseView()
      try { await invoke(handle, "close", { instanceId: id }) }
      catch (cleanup) {
        throw { source: "desktop", operation: "extension_open", type: "dependency_error",
          message: "Extension mount and cleanup failed", data: [], causes: [
            normalize_error(cause, { source: "desktop", operation: "extension_mount" }),
            normalize_error(cleanup, { source: "desktop", operation: "extension_close" }),
          ] }
      }
      throw cause
    }
  }

  async function reuse(extensionId: string, conversationId: string): Promise<boolean> {
    const spec = await (await extensionCatalog).requireInstalled(extensionId)
    if (spec.view !== "right.panel" || panel?.extensionId !== spec.id)
      return false
    if (panel.switchLifecycle === "retain" || canReuseExtensionPanel(panel, spec))
      return true
    const context = await sendChat({ method: "panel_context", conversationId })
    if (context.error) throw context.error
    if (!object(context.value) || typeof context.value.repositoryPath !== "string")
      throw error("extension_reuse", "Chat Workspace returned invalid repository context")
    return canReuseExtensionPanel(panel, spec, context.value.repositoryPath)
  }

  async function activateRetained(extensionId: string, revision: unknown):
    Promise<false | { reused: true; assetUrl: string }> {
    if (typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1)
      throw error("extension_retain", "Invalid panel switch revision")
    if (revision < panelSwitchRevision) return false
    const retained = retainedPanels.get(extensionId)
    if (!retained || retained.switchLifecycle !== "retain") return false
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

  function selectActiveRepository(request: unknown): Promise<Result> {
    // Serialize every repository handoff: older navigation cannot finish late.
    const next = repositoryDispatch.catch(() => undefined).then(async (): Promise<Result> => {
      try {
        if (!object(request) || typeof request.conversationId !== "string" ||
          !request.conversationId || typeof request.repositoryPath !== "string" ||
          !isAbsolute(request.repositoryPath))
          throw error("active_repository", "Invalid repository selection")
        const context = await sendChat({ method: "panel_context", conversationId: request.conversationId })
        if (context.error) throw context.error
        if (!object(context.value) || typeof context.value.repositoryPath !== "string" ||
          resolve(context.value.repositoryPath).toLowerCase() !== resolve(request.repositoryPath).toLowerCase())
          throw error("active_repository", "Repository selection does not match the conversation")
        const path = resolve(request.repositoryPath)
        if (activeRepositoryPath !== null && activeRepositoryPath.toLowerCase() === path.toLowerCase())
          return { value: { changed: false, repositoryPath: path }, error: null }
        const git = panel?.extensionId === "github" ? panel : retainedPanels.get("github")
        if (git) {
          await invoke(git.handle, "set_repository", { instanceId: git.id, repositoryPath: path })
          git.repositoryPath = path
        }
        activeRepositoryPath = path
        return { value: { changed: true, repositoryPath: path }, error: null }
      } catch (cause) { return resultError(cause, "active_repository") }
    })
    repositoryDispatch = next
    return next
  }

  return {
    getPanel: (): DesktopPanel | null => panel,
    getRetainedExtensionIds: (): string[] => [...retainedPanels.keys()],
    getActiveRepositoryPath: (): string | null => activeRepositoryPath,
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
    selectActiveRepository,
  }
}
