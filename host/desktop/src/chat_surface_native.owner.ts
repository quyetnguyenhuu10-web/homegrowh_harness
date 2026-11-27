import type { ChatUISnapshot, ChatUIProps, ChatUIAction } from "@hh/desktop-protocol/types"
import { randomUUID } from "node:crypto"
import { isAbsolute, resolve } from "node:path"
import { stat } from "node:fs/promises"
import { clipboard, dialog, ipcMain, session, shell, WebContentsView, type BrowserWindow,
  type IpcMainInvokeEvent, type WebContents } from "electron"
import type { ChatSurfaceDescriptor, ChatSurfaceNavigationIntent, Result, ProtocolError } from "@hh/desktop-protocol/types"
import { createClipboardChunkOwner } from "../../renderer/src/clipboard_stream.shared_leaf.js"

type Surface = {
  descriptor: ChatSurfaceDescriptor
  token: string
  src: string
  partition: string
  active: boolean
  authorized: boolean
  guest?: WebContents
  view?: WebContentsView
  lastBorderRadius?: number
  ready: boolean
  closing?: boolean
  draftCreatedId?: string
  draftSendAccepted?: boolean
  createdAt: number
  timeline: { stage: string; ms: number; detail?: string }[]
  reserve: 0 | 344
  resolveReady(): void
  rejectReady(cause: unknown): void
  whenReady: Promise<void>
  released: Promise<unknown>
  acknowledgeRelease(cause: unknown): void
  frontendLease?: { close(): Promise<void> }
}
type GuestParams = { src?: string; partition?: string; preload?: string }
const validId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9:_-]{0,159}$/.test(value)
const validConversationId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/.test(value)
export function isChatSurfaceDescriptor(value: unknown): value is ChatSurfaceDescriptor {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const descriptor = value as Record<string, unknown>
  return validId(descriptor.surfaceId) && validId(descriptor.slotId)
    && (validConversationId(descriptor.conversationId) && descriptor.draftRepositoryPath === undefined
      || descriptor.conversationId === "" && descriptor.kind === "primary"
        && typeof descriptor.draftRepositoryPath === "string"
        && descriptor.draftRepositoryPath.length <= 4096 && !descriptor.draftRepositoryPath.includes("\0")
        && isAbsolute(descriptor.draftRepositoryPath))
    && (descriptor.kind === "primary" || descriptor.kind === "sidebar" || descriptor.kind === "vendor")
    && (descriptor.vendorExtensionId === undefined
      || descriptor.kind === "sidebar" && (typeof descriptor.vendorExtensionId === "string" && /^[a-z][a-z0-9-]{0,127}$/.test(descriptor.vendorExtensionId)))
}

/** Host grants only a temporary capability. The Host preload, not React,
 * inserts the webview into its existing empty outlet. Its guest is authenticated
 * by the exact mint-once URL AND its ephemeral, isolated session partition. */
export function registerChatSurfaceNativeOwner(deps: {
  protocol: {
    isChatUIProps(value: unknown): value is ChatUIProps
    isChatUIAction(value: unknown, props: ChatUIProps): value is ChatUIAction
    error(operation: string, message: string, data?: unknown[]): ProtocolError
    object(value: unknown): value is Record<string, unknown>
  }
  window: BrowserWindow
  url: () => string
  spawnFrontend?: (conversationId: string) => Promise<{ url: string; close(): Promise<void> }>
  assertParentSender: (event: IpcMainInvokeEvent) => void
  resultError: (cause: unknown, operation: string) => Result
}) {
  const { error, object, isChatUIProps, isChatUIAction } = deps.protocol
  const clipboardChunks = createClipboardChunkOwner(value => clipboard.writeText(value), randomUUID)
  const surfaces = new Map<string, Surface>()
  const chatUI = new Map<string, { slotId?: string; surfaceId?: string; snapshots: ChatUISnapshot[] }>()
  const uiOwner = (surface: Surface) => [...chatUI].find(([id, entry]) =>
    // Presentation belongs to the granted surface, NOT its nested geometry slot.
    surface.descriptor.kind === "vendor" && (entry.surfaceId !== undefined
      ? surface.descriptor.surfaceId === entry.surfaceId : surface.descriptor.slotId === entry.slotId)
    || surface.descriptor.kind === "sidebar" && surface.descriptor.vendorExtensionId === id)
  const pushUI = (surface: Surface) => {
    if (surface.ready && surface.guest && !surface.guest.isDestroyed())
      surface.guest.send("desktop:chat-surface-ui-state", uiOwner(surface)?.[1].snapshots ?? [])
  }
  const { window } = deps
  let disposed = false
  let captureHostEscape = false
  let overviewPresentation: { visible: boolean; html: string } = { visible: false, html: "" }
  const mark = (surface: Surface, stage: string, detail?: string) => {
    // Never record the opaque grant URL/token or the conversation's contents.
    surface.timeline.push({ stage, ms: Date.now() - surface.createdAt, ...(detail ? { detail } : {}) })
    if (surface.timeline.length > 24) surface.timeline.shift()
  }
  const stageReport = (surface: Surface) => ({
    surfaceId: surface.descriptor.surfaceId,
    kind: surface.descriptor.kind,
    elapsedMs: Date.now() - surface.createdAt,
    authorized: surface.authorized,
    attached: !!surface.guest,
    rendererDestroyed: surface.guest?.isDestroyed() ?? null,
    guestLoading: surface.guest && !surface.guest.isDestroyed() ? surface.guest.isLoading() : null,
    guestProcessId: surface.guest && !surface.guest.isDestroyed()
      ? surface.guest.getOSProcessId() : null,
    timeline: surface.timeline,
  })

  const remove = (surfaceId: string) => {
    const old = surfaces.get(surfaceId)
    if (!old) return
    surfaces.delete(surfaceId)
    old.active = false
    old.rejectReady(error("chat_surface_close", "Chat Surface closed before ready"))
    if (old.view) {
      try { if (!window.isDestroyed()) window.contentView.removeChildView(old.view) } catch { /* window closing */ }
    }
    if (old.guest && !old.guest.isDestroyed())
      old.guest.close({ waitForBeforeUnload: false })
    return old.frontendLease?.close()
  }
  const destroy = () => {
    if (disposed) return
    disposed = true
    for (const id of [...surfaces.keys()]) void remove(id)?.catch(() => undefined)
    for (const channel of ["open", "await-ready", "close", "context", "ready",
      "release-done", "system", "navigate", "promote", "overlay-escape", "overview-reserve", "geometry",
      "overview-present", "overview-action", "ui-state", "ui-action"])
      ipcMain.removeHandler(`desktop:chat-surface-${channel}`)
  }
  const assertParent = (event: IpcMainInvokeEvent) => {
    if (disposed || window.isDestroyed()) throw error("chat_surface", "Desktop surface owner is closed")
    deps.assertParentSender(event)
  }
  const handle = <T>(name: string, operation: string,
    fn: (event: IpcMainInvokeEvent, ...args: unknown[]) => T | Promise<T>) =>
    ipcMain.handle(name, async (event, ...args): Promise<Result<T>> => {
      try { return { value: await fn(event, ...args), error: null } }
      catch (cause) { return deps.resultError(cause, operation) as Result<T> }
    })

  /** Called ONLY by the main window's will-attach-webview hook. All generic
   * extension browsers retain their original preload-stripped policy. */
  const authorizeWebview = (preferences: Electron.WebPreferences,
    params: GuestParams): "allow" | "deny" | "generic" => {
    const src = typeof params.src === "string" ? params.src : ""
    const partition = typeof params.partition === "string" ? params.partition : ""
    let requestedToken: string | null = null
    try { requestedToken = new URL(src).searchParams.get("hh_chat_surface") } catch { /* malformed */ }
    if (!requestedToken && !partition.startsWith("chat-surface-")) return "generic"
    const grant = [...surfaces.values()].find(surface => surface.token === requestedToken)
    if (!grant || !grant.active || grant.authorized || grant.src !== src
      || grant.partition !== partition || params.preload) return "deny"
    grant.authorized = true
    mark(grant, "webview-authorized")
    preferences.preload = resolve(__dirname, "chat_surface_preload.cjs")
    preferences.nodeIntegration = false
    preferences.contextIsolation = true
    preferences.sandbox = true
    preferences.webSecurity = true
    preferences.webviewTag = false
    preferences.allowRunningInsecureContent = false
    return "allow"
  }

  /** Bind by the actual Electron session object, not attach-event order: a
   * generic browser webview can attach concurrently without stealing a grant. */
  const bindWebview = (guest: WebContents): boolean => {
    const grant = [...surfaces.values()].find(surface =>
      surface.active && surface.authorized && !surface.guest
      && guest.session === session.fromPartition(surface.partition))
    if (!grant) return false
    grant.guest = guest
    mark(grant, "guest-attached")
    guest.setWindowOpenHandler(() => ({ action: "deny" }))
    guest.on("dom-ready", () => mark(grant, "guest-dom-ready"))
    guest.on("did-finish-load", () => mark(grant, "guest-finished-load"))
    guest.on("did-start-loading", () => mark(grant, "guest-start-loading"))
    guest.on("did-stop-loading", () => mark(grant, "guest-stop-loading"))
    guest.on("preload-error", (_event, _path, cause) => {
      mark(grant, "preload-error", String(cause).slice(0, 500))
      grant.rejectReady(error("chat_surface_open", "Chat Workspace scoped preload failed",
        [stageReport(grant)]))
    })
    guest.on("will-navigate", event => event.preventDefault())
    guest.on("will-redirect", event => event.preventDefault())
    guest.on("did-fail-load", (_event, code, detail, _url, isMainFrame) => {
      if (isMainFrame && code !== -3)
        grant.rejectReady(error("chat_surface_open", "Isolated Chat Workspace failed to load",
          [stageReport(grant), { detail, code }]))
    })
    guest.on("render-process-gone", (_event, details) => {
      mark(grant, "guest-render-process-gone", details.reason)
      grant.rejectReady(error("chat_surface_open", "Chat Workspace guest renderer exited",
        [stageReport(grant)]))
    })
    guest.on("before-input-event", (inputEvent, input) => {
      if (!captureHostEscape || !grant.active || input.type !== "keyDown"
        || input.key !== "Escape" && input.code !== "Escape") return
      inputEvent.preventDefault()
      if (!window.isDestroyed() && !window.webContents.isDestroyed())
        window.webContents.send("desktop:chat-surface-escape")
    })
    guest.session.setPermissionRequestHandler((_sender, _permission, reply) => reply(false))
    return true
  }
  /** A native WebContentsView uses the same restricted child preload/IPC as
   * the previous OOPIF guest, without sharing a compositor or React event loop
   * with the Host. Geometry is reported by the Host from the REAL DOM slot. */
  const bindNativeView = (surface: Surface, view: WebContentsView) => {
    const guest = view.webContents
    surface.view = view
    surface.guest = guest
    surface.authorized = true
    mark(surface, "native-view-attached")
    guest.setWindowOpenHandler(() => ({ action: "deny" }))
    guest.on("preload-error", (_event, _path, cause) => {
      mark(surface, "preload-error", String(cause).slice(0, 500))
      surface.rejectReady(error("chat_surface_open", "Chat Workspace scoped preload failed",
        [stageReport(surface)]))
    })
    guest.on("did-fail-load", (_event, code, detail, _url, mainFrame) => {
      if (mainFrame && code !== -3)
        surface.rejectReady(error("chat_surface_open", "Isolated Chat Workspace failed to load",
          [stageReport(surface), { code, detail }]))
    })
    guest.on("render-process-gone", (_event, details) => {
      mark(surface, "guest-render-process-gone", details.reason)
      surface.rejectReady(error("chat_surface_open", "Chat Workspace native renderer exited",
        [stageReport(surface)]))
    })
    guest.on("will-navigate", event => event.preventDefault())
    guest.on("will-redirect", event => event.preventDefault())
    guest.on("before-input-event", (event, input) => {
      if (!captureHostEscape || input.type !== "keyDown"
        || input.key !== "Escape" && input.code !== "Escape") return
      event.preventDefault()
      if (!window.webContents.isDestroyed()) window.webContents.send("desktop:chat-surface-escape")
    })
    guest.session.setPermissionRequestHandler((_sender, _permission, done) => done(false))
  }

  const openSurface = async (descriptor: unknown) => {
    if (!isChatSurfaceDescriptor(descriptor))
      throw error("chat_surface_open", "Invalid Chat Workspace surface descriptor")
    if (surfaces.has(descriptor.surfaceId))
      throw error("chat_surface_open", "Duplicate Chat Workspace surface", [{ surfaceId: descriptor.surfaceId }])
    const entry = new URL(deps.url())
    if (entry.protocol !== "http:" || entry.hostname !== "127.0.0.1" || !entry.port
      || entry.username || entry.password || !entry.pathname.endsWith(".html"))
      throw error("chat_surface_open", "Invalid Chat Workspace renderer URL")
    const token = randomUUID() + randomUUID()
    entry.searchParams.set("hh_chat_surface", token)
    const partition = "temp:chat-surface-" + token
    let resolveReady!: () => void, rejectReady!: (cause: unknown) => void
    const whenReady = new Promise<void>((resolve, reject) => {
      resolveReady = resolve
      rejectReady = reject
    })
    // Early close and renderer failure can reject before await-ready is sent.
    void whenReady.catch(() => undefined)
    let acknowledgeRelease!: (cause: unknown) => void
    const released = new Promise<unknown>(resolve => { acknowledgeRelease = resolve })
    const surface: Surface = {
      descriptor, token, src: entry.href, partition, active: true, authorized: false,
      createdAt: Date.now(), timeline: [{ stage: "grant-created", ms: 0 }],
      ready: false, reserve: 0, resolveReady, rejectReady, whenReady, released, acknowledgeRelease,
    }
    surfaces.set(descriptor.surfaceId, surface)
    try {
      if (deps.spawnFrontend && descriptor.conversationId) {
        const lease = await deps.spawnFrontend(descriptor.conversationId)
        if (!surface.active || disposed) {
          await lease.close()
          throw error("chat_surface_open", "Surface closed during frontend spawn")
        }
        surface.frontendLease = lease
        const childEntry = new URL(lease.url)
        if (childEntry.protocol !== "http:" || childEntry.hostname !== "127.0.0.1"
          || !childEntry.port || childEntry.username || childEntry.password || childEntry.hash
          || childEntry.pathname !== "/index.html" || !childEntry.searchParams.get("hh_chat_surface")
          || !childEntry.searchParams.get("cap"))
          throw error("chat_surface_open", "Invalid spawned frontend URL")
        surface.src = childEntry.href
        surface.token = childEntry.searchParams.get("hh_chat_surface")!
      }
      const view = new WebContentsView({ webPreferences: {
        preload: resolve(__dirname, "chat_surface_preload.cjs"),
        partition, sandbox: true, contextIsolation: true, nodeIntegration: false,
        webSecurity: true, backgroundThrottling: false,
      } })
      bindNativeView(surface, view)
      window.contentView.addChildView(view)
      view.setVisible(false)
      void view.webContents.loadURL(surface.src).catch(cause => {
        mark(surface, "native-load-failed", String(cause).slice(0, 400))
        surface.rejectReady(cause)
      })
    } catch (cause) {
      await remove(descriptor.surfaceId)
      throw cause
    }
    return { src: surface.src, partition }
  }
  handle("desktop:chat-surface-open", "chat_surface_open", (event, descriptor) => {
    assertParent(event)
    return openSurface(descriptor)
  })
  handle("desktop:chat-surface-geometry", "chat_surface_geometry", (event, surfaceId, rect) => {
    assertParent(event)
    if (!validId(surfaceId) || !object(rect)) return false
    const surface = surfaces.get(surfaceId)
    if (!surface?.active || !surface.view) return false
    const { x, y, width, height, visible, borderRadius } = rect
    if (![x, y, width, height].every(value => typeof value === "number"
      && Number.isFinite(value)) || typeof visible !== "boolean") return false
    if (borderRadius !== undefined && (typeof borderRadius !== "number"
      || !Number.isFinite(borderRadius) || borderRadius < 0 || borderRadius > 64)) return false
    const frame = window.getContentBounds()
    const left = Math.max(0, Math.min(frame.width, Math.ceil(x as number)))
    const top = Math.max(0, Math.min(frame.height, Math.ceil(y as number)))
    const right = Math.max(left, Math.min(frame.width, Math.floor((x as number) + (width as number))))
    const bottom = Math.max(top, Math.min(frame.height, Math.floor((y as number) + (height as number))))
    const show = visible && right > left && bottom > top
    // A hidden native guest can be pre-sized to the panel's final width while
    // its Host outlet is still revealing. Hide BEFORE moving it so its native
    // compositor layer cannot paint outside the narrower Host DOM panel.
    if (!show) surface.view.setVisible(false)
    if (right > left && bottom > top) {
      surface.view.setBounds({ x:left, y:top, width:right-left, height:bottom-top })
      if (borderRadius !== undefined && surface.lastBorderRadius !== borderRadius) {
        // Native clipping is essential: a DOM border-radius cannot clip a
        // WebContentsView painted in Chromium's separate compositor layer.
        surface.view.setBorderRadius(borderRadius)
        surface.lastBorderRadius = borderRadius
      }
    }
    if (show) surface.view.setVisible(true)
    return true
  })

  handle("desktop:chat-surface-await-ready", "chat_surface_open", async (event, surfaceId) => {
    assertParent(event)
    if (!validId(surfaceId)) throw error("chat_surface_open", "Invalid Chat Surface ID")
    const surface = surfaces.get(surfaceId)
    if (!surface) throw error("chat_surface_open", "Unknown or closed Chat Surface")
    // The guest owns readiness. A slow import or first-load compilation must
    // not revoke its only viewport or trigger a Host DOM transcript fallback.
    // Explicit child errors and close still reject the pending readiness.
    await surface.whenReady
    if (!surface.active) throw error("chat_surface_open", "Chat Surface closed during mount")
    return true
  })

  handle("desktop:chat-surface-overlay-escape", "chat_surface_overlay_escape", (event, active) => {
    assertParent(event)
    if (typeof active !== "boolean")
      throw error("chat_surface_overlay_escape", "Invalid Host overlay state")
    captureHostEscape = active
    return true
  })

  handle("desktop:chat-surface-overview-reserve", "chat_surface_overview_reserve",
    (event, surfaceId, pixels) => {
      assertParent(event)
      if (!validId(surfaceId) || pixels !== 0 && pixels !== 344)
        throw error("chat_surface_overview_reserve", "Invalid Overview reserve")
      const surface = surfaces.get(surfaceId)
      if (!surface || surface.descriptor.kind !== "primary") return false
      surface.reserve = pixels
      if (surface.ready && surface.guest && !surface.guest.isDestroyed())
        surface.guest.send("desktop:chat-surface-overview-reserve", pixels)
      return true
    })
  /** Source of truth stays in the original Host Overview. A native chat view
   * always paints over BrowserWindow DOM; only its PRESENTATION is mirrored
   * into the child's existing renderer, never a second extension controller. */
  handle("desktop:chat-surface-overview-present", "chat_surface_overview_present",
    (event, value) => {
      assertParent(event)
      if (!object(value) || typeof value.visible !== "boolean"
        || typeof value.html !== "string" || value.html.length > 192 * 1024)
        throw error("chat_surface_overview_present", "Invalid native Overview presentation")
      overviewPresentation = { visible: value.visible, html: value.visible ? value.html : "" }
      for (const surface of surfaces.values()) {
        if (surface.active && surface.ready && surface.descriptor.kind === "primary"
          && surface.guest && !surface.guest.isDestroyed())
          surface.guest.send("desktop:chat-surface-overview-present", overviewPresentation)
      }
      return true
    })

  handle("desktop:chat-surface-ui-state", "chat_ui_state", (event, value) => {
    assertParent(event)
    if (!object(value) || typeof value.extensionId !== "string" || !/^[a-z][a-z0-9-]{0,127}$/.test(value.extensionId)
      || value.slotId !== undefined && !validId(value.slotId)
      || value.surfaceId !== undefined && !validId(value.surfaceId)
      || !Array.isArray(value.snapshots) || value.snapshots.length > 8)
      throw error("chat_ui_state", "Invalid chat UI snapshot")
    const ids = new Set<string>()
    for (const entry of value.snapshots) {
      if (!object(entry) || typeof entry.id !== "string" || !/^[a-zA-Z0-9_-]{1,80}$/.test(entry.id)
        || !validId(entry.instanceId) || entry.placement !== "chat.overlay" || entry.component !== "mode-pill"
        || !isChatUIProps(entry.props) || ids.has(entry.id)) throw error("chat_ui_state", "Invalid chat UI contribution")
      ids.add(entry.id)
    }
    chatUI.set(value.extensionId, { slotId: value.slotId as string | undefined,
      surfaceId: value.surfaceId as string | undefined, snapshots: value.snapshots as ChatUISnapshot[] })
    for (const surface of surfaces.values()) if (surface.active) pushUI(surface)
    if (!value.snapshots.length) chatUI.delete(value.extensionId)
    return true
  })

  const closeSurface = async (surfaceId: unknown) => {
    if (!validId(surfaceId)) throw error("chat_surface_close", "Invalid surface identity")
    const surface = surfaces.get(surfaceId)
    if (!surface) return true
    surface.closing = true
    let timer: ReturnType<typeof setTimeout> | undefined
    let releaseFailure: unknown = null
    try {
      if (surface.guest && !surface.guest.isDestroyed() && surface.ready) {
        surface.guest.send("desktop:chat-surface-request-close")
        releaseFailure = await Promise.race([surface.released, new Promise<unknown>(resolve => {
          timer = setTimeout(() => resolve(error("chat_surface_close",
            "Child did not acknowledge view release within 2 seconds", [{ surfaceId }])), 2000)
        })])
      }
    } finally {
      if (timer) clearTimeout(timer)
      await remove(surfaceId)
    }
    if (releaseFailure) throw releaseFailure
    return true
  }
  handle("desktop:chat-surface-close", "chat_surface_close", (event, surfaceId) => {
    assertParent(event)
    return closeSurface(surfaceId)
  })

  const assertChild = (event: IpcMainInvokeEvent): Surface => {
    if (disposed || event.senderFrame !== event.sender.mainFrame)
      throw error("chat_surface_context", "Unexpected surface frame")
    const grant = [...surfaces.values()].find(surface =>
      surface.active && surface.authorized && surface.guest === event.sender)
    if (!grant || event.sender.session !== session.fromPartition(grant.partition)
      || event.senderFrame.url !== grant.src)
      throw error("chat_surface_context", "Unknown or navigated Chat Workspace guest")
    return grant
  }
  handle("desktop:chat-surface-context", "chat_surface_context", event => {
    const surface = assertChild(event)
    mark(surface, "child-context-requested")
    return surface.descriptor
  })
  handle("desktop:chat-surface-promote", "chat_surface_promote", (event, conversationId) => {
    const surface = assertChild(event)
    const descriptor = surface.descriptor
    if (surface.closing || descriptor.kind !== "primary" || descriptor.conversationId
      || !descriptor.draftRepositoryPath || !validConversationId(conversationId)
      || surface.draftCreatedId !== conversationId || !surface.draftSendAccepted)
      throw error("chat_surface_promote", "Draft has no matching accepted first Send")
    if ([...surfaces.values()].some(other => other !== surface && other.active
      && other.descriptor.conversationId === conversationId))
      throw error("chat_surface_promote", "Conversation already owns another native surface")
    const { draftRepositoryPath: _draft, ...bound } = descriptor
    surface.descriptor = { ...bound, conversationId }
    mark(surface, "draft-promoted")
    if (!window.webContents.isDestroyed()) window.webContents.send("desktop:chat-surface-promoted",
      { surfaceId: descriptor.surfaceId, conversationId })
    return true
  })
  handle("desktop:chat-surface-ready", "chat_surface_ready", event => {
    const surface = assertChild(event)
    if (!surface.ready) {
      surface.ready = true
      mark(surface, "child-react-ready")
      surface.resolveReady()
      pushUI(surface)
      surface.guest?.send("desktop:chat-surface-overview-reserve", surface.reserve)
      if (surface.descriptor.kind === "primary")
        surface.guest?.send("desktop:chat-surface-overview-present", overviewPresentation)

    }
    return true
  })
  handle("desktop:chat-surface-release-done", "chat_surface_release", (event, cause) => {
    assertChild(event).acknowledgeRelease(cause ?? null)
    return true
  })
  handle("desktop:chat-surface-overview-action", "chat_surface_overview_action",
    (event, action) => {
      const surface = assertChild(event)
      if (surface.descriptor.kind !== "primary" || !overviewPresentation.visible
        || typeof action !== "string"
        || !/^(catalog|extension:[a-z][a-z0-9-]{0,127})$/.test(action))
        throw error("chat_surface_overview_action", "Invalid Overview action")
      if (!window.webContents.isDestroyed())
        window.webContents.send("desktop:chat-surface-overview-action", action)
      return true
    })
  handle("desktop:chat-surface-ui-action", "chat_ui_action", (event, value) => {
    const surface = assertChild(event)
    const owner = uiOwner(surface)
    if (!surface.view?.getVisible() || !owner || !object(value)) throw error("chat_ui_action", "Unavailable chat UI surface")
    const entry = owner[1].snapshots.find(item => item.id === value.id && item.instanceId === value.instanceId)
    if (!entry || !isChatUIAction(value.intent, entry.props)) throw error("chat_ui_action", "Invalid or stale chat UI action")
    if (!window.webContents.isDestroyed()) window.webContents.send("desktop:chat-surface-ui-action", {
      extensionId: owner[0], slotId: surface.descriptor.kind === "vendor"
        ? owner[1].slotId : surface.descriptor.slotId, event: value,
    })
    return true
  })
  handle("desktop:chat-surface-system", "chat_surface_system", async (event, method, input) => {
    assertChild(event)
    if (method === "copyTextChunk") {
      // Child WebContentsView grants are verified with the same isolation,
      // URL and session policy as its existing inline clipboard operation.
      return clipboardChunks.execute(event.sender.id, input)
    }
    if (method === "copyText") {
      if (typeof input !== "string" || input.length > 16 * 1024 * 1024)
        throw error("chat_surface_system", "Invalid clipboard text")
      clipboard.writeText(input)
      return true
    }
    if (method === "chooseRepository") {
      if (input !== undefined) throw error("chat_surface_system", "Unexpected chooser input")
      const selected = await dialog.showOpenDialog(window, { title: "Chọn thư mục dự án",
        properties: ["openDirectory"] })
      return selected.canceled ? null : selected.filePaths[0] ?? null
    }
    if (method === "openRepository") {
      if (typeof input !== "string" || input.length > 4096 || !isAbsolute(input))
        throw error("chat_surface_system", "Repository path must be absolute")
      const info = await stat(input)
      if (!info.isDirectory()) throw error("chat_surface_system", "Repository path is not a directory")
      const failed = await shell.openPath(input)
      if (failed) throw error("chat_surface_system", "System could not open repository",
        [{ path: input, reason: failed }])
      return true
    }
    throw error("chat_surface_system", "Unknown scoped native action")
  })
  handle("desktop:chat-surface-navigate", "chat_surface_navigate", (event, intent) => {
    const surface = assertChild(event)
    if (!object(intent) || intent.type !== "new_conversation"
      || typeof intent.repositoryPath !== "string" || !intent.repositoryPath.trim()
      || intent.repositoryPath.length > 4096 || intent.repositoryPath.includes("\0"))
      throw error("chat_surface_navigate", "Invalid Chat Workspace navigation intent")
    const request: ChatSurfaceNavigationIntent = {
      type: "new_conversation", repositoryPath: intent.repositoryPath,
    }
    if (!window.webContents.isDestroyed()) window.webContents.send("desktop:chat-surface-navigation",
      { surfaceId: surface.descriptor.surfaceId, intent: request })
    return true
  })

  window.once("closed", destroy)
  return {
    destroy,
    openSurface,
    closeSurface,
    async closeAll() {
      const results = await Promise.allSettled([...surfaces.keys()].map(closeSurface))
      const rejected = results.find(result => result.status === "rejected")
      if (rejected?.status === "rejected") throw rejected.reason
    },
    async readyGuest(surfaceId: string) {
      const surface = surfaces.get(surfaceId)
      if (!surface) throw error("chat_surface_open", "Unknown surface")
      await surface.whenReady
      if (!surface.active || !surface.guest || surface.guest.isDestroyed())
        throw error("chat_surface_open", "Surface is no longer available")
      return surface.guest
    },
    clear: () => { for (const id of [...surfaces.keys()]) void remove(id)?.catch(() => undefined) },
    count: () => surfaces.size,
    assertChatSender: (event: IpcMainInvokeEvent) => assertChild(event).descriptor,
    // Called only by the trusted desktop:chat-request dispatcher after the
    // backend replies; never accept a guest's self-reported creation/Send.
    recordDraftRequest(event: IpcMainInvokeEvent, request: unknown, result: Result) {
      const surface = [...surfaces.values()].find(candidate => candidate.active && candidate.guest === event.sender)
      if (!surface || !surface.descriptor.draftRepositoryPath || surface.descriptor.conversationId
        || result.error || !object(request) || !object(result.value)) return
      if (request.method === "create" && request.select === false
        && request.repositoryPath === surface.descriptor.draftRepositoryPath
        && validConversationId(result.value.id)) {
        if (surface.draftCreatedId && surface.draftCreatedId !== result.value.id) return
        surface.draftCreatedId = result.value.id
      } else if (request.method === "send" && object(request.input)
        && surface.draftCreatedId && request.input.conversationId === surface.draftCreatedId
        && typeof request.input.id === "string" && result.value.sendId === request.input.id
        && result.value.accepted === true) surface.draftSendAccepted = true
    },
    authorizeWebview,
    bindWebview,
  }
}
