/** @shared-leaf-reason: The independent Web plugin surfaces for both Codex
 * and Antigravity must use the same script-identity, grant, mount and dispose
 * protocol, forked verbatim from the existing Desktop Host view owner.
 * @shared-leaf-alternatives: Importing Desktop's private owner would breach the
 * Host boundary; duplicating the loader for each Web vendor would permit
 * divergent authorization, lifecycle and mount semantics.
 * Host extension slot: one active contribution, independently owned by the
 * installed extension. Host does not allocate Git, diff or tool-specific DOM.
 */
import type { EmbeddedViewContribution, OverviewSummary, OverviewContribution, ProtocolError } from "@hh/desktop-protocol/types"
// Web Host forks the production Host's view loader/registration lifecycle.
// Locale support is an optional structural port; Desktop remains untouched.
type HostLanguageOwner = {
  current(): "vi" | "en"
  subscribe(listener: (locale: "vi" | "en") => void): () => void
}
export type ViewContribution = EmbeddedViewContribution

export function createViewContributionOwner(options: { runtimeId?: string; slotIds?: Record<string, string>;
  protocol: {
    error(operation: string, message: string, data?: unknown[]): ProtocolError
    object(value: unknown): value is Record<string, unknown>
    normalizeError(cause: unknown, context: { source: string; operation: string }): ProtocolError
  }
  language?: HostLanguageOwner;
  conversationScope?: (id: string, outlet: HTMLElement) => { api: import("@hh/desktop-protocol/types").VendorConversationAPI; dispose(): void }
}) {
  const { error, object, normalizeError: normalize_error } = options.protocol
  const runtimeId = options.runtimeId ?? "hh-extension-view"
  const slotIds = { ...options.slotIds }
  let expected: string | null = null
  let assetBase = ""
  let overviewSpec: OverviewContribution | undefined
  const overviewListeners = new Set<() => void>()
  const overviewChanged = () => { for (const listener of overviewListeners) listener() }
  let mountFailure: unknown = null
  // A validated extension owns its synchronous mount callback before its
  // disposer has been returned and the committed view can be recorded.
  // This authority must never escape that one call (including on throw).
  let mounting: { id: string; tabMode?: "independent" } | null = null
  type Registered = { id: string; dispose(): void; switchLifecycle: "retain" | "dispose";
    tabMode?: "independent";
    language?: ViewContribution["language"]; summary?: OverviewSummary }
  let registered: Registered | null = null
  type Retained = { registered: Registered; outlet: HTMLElement;
    stylesheet: HTMLLinkElement | null; script: HTMLScriptElement | null; assetBase: string }
  // Durable views belong to their extension, not to the one visible slot.
  // Switching A -> B -> A must never evict A while B is parked.
  const retained = new Map<string, Retained>()
  const stopLanguage = options.language?.subscribe(locale => {
    registered?.language?.setLocale(locale)
    for (const view of retained.values()) view.registered.language?.setLocale(locale)
  })
  let stylesheet: HTMLLinkElement | null = null
  let script: HTMLScriptElement | null = null
  let loading: AbortController | null = null
  const clear = () => {
    loading?.abort()
    loading = null
    const previous = registered
    registered = null
    expected = null
    mountFailure = null
    assetBase = ""
    overviewSpec = undefined
    try { previous?.dispose() }
    catch (cause) { throw normalize_error(cause, { source: "desktop", operation: "unmount_view" }) }
    finally {
      script?.remove()
      stylesheet?.remove()
      script = null
      stylesheet = null
      document.getElementById(runtimeId)?.replaceChildren()
      for (const id of Object.values(slotIds)) document.getElementById(id)?.replaceChildren()
      overviewChanged()
    }
  }
  const register = ({ extensionId, viewIds, mount, language, switchLifecycle = "dispose", tabMode }: ViewContribution): void => {
    try {
    if (!expected || extensionId !== expected || registered)
      throw error("register_view", "Unexpected extension contribution", [{ extension_id: extensionId, runtime_id: runtimeId }])
    // Registration must come from the currently loaded Host-authorized asset.
    // A script from a cancelled mount must not claim the next panel when the
    // same extension is reopened against a different repository.
    if (!script || document.currentScript !== script)
      throw error("register_view", "Contribution script is not the current authorized entry",
        [{ extension_id: extensionId, runtime_id: runtimeId,
          expected_script: script?.src, actual_script: document.currentScript?.getAttribute("src") }])
    if (!Array.isArray(viewIds) || !viewIds.every(id => typeof id === "string" && id.length > 0) ||
      new Set(viewIds).size !== viewIds.length || typeof mount !== "function")
      throw error("register_view", "Invalid extension view contract", [{ extension_id: extensionId }])
    if (switchLifecycle !== "retain" && switchLifecycle !== "dispose")
      throw error("register_view", "Invalid extension switch lifecycle")
    if (tabMode !== undefined && tabMode !== "independent")
      throw error("register_view", "Invalid extension tab mode")
    if (language !== undefined && (!language || typeof language.setLocale !== "function"))
      throw error("register_view", "Invalid plugin language API", [{ extension_id: extensionId }])
    if (!document.getElementById(runtimeId)) throw error("register_view", "Host extension outlet is missing", [{ runtime_id: runtimeId }])
    for (const id of Object.values(slotIds)) if (!document.getElementById(id))
      throw error("register_view", "Host contribution slot is missing", [{ slot_id: id }])
    // Host supplies current locale before any plugin DOM is mounted.
    language?.setLocale(options.language?.current() ?? "vi")
    let dispose: () => void
    let live = true
    let summary: OverviewSummary | undefined
    let mounted: Registered | undefined
    const spec = overviewSpec
    const publishOverview = spec ? (value: OverviewSummary) => {
      if (!live) return
      const translated = "localizations" in value ? value.localizations : undefined
      if (!object(value) || (value.state === "ready"
        ? value.kind !== spec.summary || (value.kind === "diff"
          ? ![value.additions, value.deletions].every(n => Number.isSafeInteger(n) && n >= 0)
          : typeof value.text !== "string")
        : !["loading", "unavailable", "error"].includes(value.state) || typeof value.message !== "string") ||
        translated !== undefined && (!object(translated) ||
          Object.keys(translated).some(locale => locale !== "vi" && locale !== "en") ||
          Object.values(translated).some(text => typeof text !== "string" || text.length > 500)))
        throw error("publish_overview", "Invalid declared Overview summary", [{ extension_id: extensionId }])
      summary = { ...value }
      if (mounted) mounted.summary = summary
      overviewChanged()
    } : undefined
    mounting = { id: extensionId, tabMode }
    const conversationScope = options.conversationScope?.(extensionId, document.getElementById(runtimeId)!)
    try { dispose = mount({ runtimeId, slotIds: { ...slotIds }, assetBase, publishOverview,
      conversations: conversationScope?.api }) }
    catch (cause) { conversationScope?.dispose(); live = false; mountFailure = cause; throw cause }
    finally { mounting = null }
    if (typeof dispose !== "function") {
      live = false; conversationScope?.dispose()
      throw error("register_view", "Extension must return view disposer", [{ extension_id: extensionId }])
    }
    const unmount = dispose
    dispose = () => { live = false; try { unmount() } finally { conversationScope?.dispose(); overviewChanged() } }
    registered = { id: extensionId, dispose, switchLifecycle, tabMode, language }
    mounted = registered
    mounted.summary = summary
    overviewChanged()
    } catch (cause) {
      // A foreign script/stale callback must not poison the authorized mount.
      // Only failures inside the currently owned entry can fail that mount.
      if (script && document.currentScript === script) mountFailure = cause
      throw cause
    }
  }
  const load = <T extends HTMLElement>(element: T, signal: AbortSignal): Promise<void> => new Promise((done, fail) => {
    const failure = (message: string) => ({ source: "desktop", operation: "load_view_asset",
      type: "dependency_error", message, data: [{
        asset: element.getAttribute("src") ?? element.getAttribute("href"), plugin_id: expected }], causes: [] })
    const abort = () => { element.remove(); fail(failure("Embedded view mount was superseded")) }
    if (signal.aborted) { abort(); return }
    signal.addEventListener("abort", abort, { once: true })
    element.addEventListener("load", () => {
      signal.removeEventListener("abort", abort)
      done()
    }, { once: true })
    element.addEventListener("error", () => {
      signal.removeEventListener("abort", abort)
      fail(failure("Embedded view asset could not load"))
    }, { once: true })
    document.head.append(element)
  })
  const park = (): boolean => {
    // Switching or hiding is navigation, not a close. Every mounted view can
    // be parked; the declared lifecycle applies only to the tab's X action.
    if (!registered) return false
    if (retained.has(registered.id))
      throw error("park_view", "An extension already owns a retained outlet",
        [{ extension_id: registered.id }])
    const outlet = document.getElementById(runtimeId)
    if (!outlet) return false
    // Keep the outlet in its original parent. Electron destroys a <webview>
    // guest when an ancestor is detached/reparented, so moving parked DOM to
    // another container silently refreshes Browser even with the same nodes.
    outlet.id = runtimeId + "-parked-" + registered.id
    outlet.hidden = true
    outlet.inert = true
    retained.set(registered.id, { registered, outlet, stylesheet, script, assetBase })
    registered = null; expected = null; stylesheet = null; script = null; assetBase = ""
    return true
  }
  const restore = (id: string, placeholder: HTMLElement): HTMLElement | null => {
    const old = retained.get(id)
    if (!old) return null
    clear()
    retained.delete(id)
    // The placeholder is the only disposable node. The parked outlet must
    // remain connected at the same DOM position for its entire lifetime.
    placeholder.remove()
    old.outlet.id = runtimeId
    old.outlet.hidden = false
    old.outlet.inert = false
    registered = old.registered
    expected = id
    assetBase = old.assetBase
    stylesheet = old.stylesheet
    script = old.script
    return old.outlet
  }
  const disposeRetained = (id?: string): void => {
    for (const [key, old] of retained) {
      if (id && key !== id) continue
      retained.delete(key)
      try { old.registered.dispose() }
      finally {
        old.script?.remove(); old.stylesheet?.remove()
        old.outlet.remove()
      }
    }
  }
  return {
    register,
    clear,
    park,
    restore,
    disposeRetained,
    overviewSummary: (id: string) => (registered?.id === id ? registered : retained.get(id)?.registered)?.summary,
    subscribeOverview(listener: () => void) {
      overviewListeners.add(listener)
      return () => { overviewListeners.delete(listener) }
    },
    disposeLanguage: () => stopLanguage?.(),
    isRetained: (id: string) => retained.has(id),
    // Only the already-owned view, a parked retained view, or the verified
    // synchronous mount callback may register a Host-owned subscription.
    ownsView: (id: string) => registered?.id === id || retained.has(id) || mounting?.id === id,
    lifecycleOf: (id: string) =>
      (registered?.id === id ? registered : retained.get(id)?.registered)?.switchLifecycle,
    tabModeOf: (id: string) =>
      (registered?.id === id ? registered : retained.get(id)?.registered)?.tabMode ??
      (mounting?.id === id ? mounting.tabMode : undefined),
    switchLifecycle: () => registered?.switchLifecycle ?? "dispose",
    current: () => registered?.id ?? null,
    accepts: (id: string) => expected === id,
    async mount(extensionId: string, assetUrl: string, scriptName: string, styleName: string,
      overview?: OverviewContribution) {
      clear()
      const controller = new AbortController()
      loading = controller
      const entry = new URL(assetUrl)
      if (entry.protocol !== "http:" || entry.hostname !== "127.0.0.1" ||
        !entry.port || entry.username || entry.password || !entry.pathname.endsWith(".html") ||
        !/^[a-zA-Z0-9_-]+\.js$/.test(scriptName) || !/^[a-zA-Z0-9_-]+\.css$/.test(styleName))
        throw error("mount_view", "Invalid extension asset descriptor", [{ plugin_id: extensionId, asset_url: assetUrl }])
      const outlet = document.getElementById(runtimeId)
      if (!outlet) throw error("mount_view", "Host extension view outlet is missing", [{ runtime_id: runtimeId }])
      expected = extensionId
      overviewSpec = overview
      assetBase = new URL("./", entry).href
      try {
        stylesheet = document.createElement("link")
        stylesheet.rel = "stylesheet"
        stylesheet.href = new URL(styleName, entry).href
        await load(stylesheet, controller.signal)
        if (controller.signal.aborted) throw error("mount_view", "Extension mount superseded")
        script = document.createElement("script")
        script.src = new URL(scriptName, entry).href
        await load(script, controller.signal)
        if (controller.signal.aborted) throw error("mount_view", "Extension mount superseded")
        if (mountFailure !== null) throw mountFailure
        if (registered?.id !== extensionId) throw error("mount_view", "Extension did not register its view", [{ plugin_id: extensionId }])
      } catch (cause) {
        try { if (loading === controller) clear() } catch (cleanup) {
          throw { source: "desktop", operation: "mount_view", type: "dependency_error",
            message: "Embedded view load and cleanup failed", data: [{ plugin_id: extensionId }], causes: [
              normalize_error(cause, { source: "desktop", operation: "mount_view" }),
              normalize_error(cleanup, { source: "desktop", operation: "unmount_view" })] }
        }
        throw cause
      }
    },
  }
}
