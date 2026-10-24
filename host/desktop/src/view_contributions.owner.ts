/** Host extension slot: one active contribution, independently owned by the
 * installed extension. Host does not allocate Git, diff or tool-specific DOM.
 */
import { error, type EmbeddedViewContribution } from "./desktop_protocol.public.js"
import { normalize_error } from "@hh/error-contract"
export type ViewContribution = EmbeddedViewContribution

export function createViewContributionOwner(options: { runtimeId?: string; slotIds?: Record<string, string> } = {}) {
  const runtimeId = options.runtimeId ?? "hh-extension-view"
  const slotIds = { ...options.slotIds }
  let expected: string | null = null
  let assetBase = ""
  let mountFailure: unknown = null
  type Registered = { id: string; dispose(): void; switchLifecycle: "retain" | "dispose" }
  let registered: Registered | null = null
  type Retained = { registered: Registered; outlet: HTMLElement; container: HTMLElement;
    stylesheet: HTMLLinkElement | null; script: HTMLScriptElement | null; assetBase: string }
  // Durable views belong to their extension, not to the one visible slot.
  // Switching A -> B -> A must never evict A while B is parked.
  const retained = new Map<string, Retained>()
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
    try { previous?.dispose() }
    catch (cause) { throw normalize_error(cause, { source: "desktop", operation: "unmount_view" }) }
    finally {
      script?.remove()
      stylesheet?.remove()
      script = null
      stylesheet = null
      document.getElementById(runtimeId)?.replaceChildren()
      for (const id of Object.values(slotIds)) document.getElementById(id)?.replaceChildren()
    }
  }
  const register = ({ extensionId, viewIds, mount, switchLifecycle = "dispose" }: ViewContribution): void => {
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
    if (!document.getElementById(runtimeId)) throw error("register_view", "Host extension outlet is missing", [{ runtime_id: runtimeId }])
    for (const id of Object.values(slotIds)) if (!document.getElementById(id))
      throw error("register_view", "Host contribution slot is missing", [{ slot_id: id }])
    let dispose: () => void
    try { dispose = mount({ runtimeId, slotIds: { ...slotIds }, assetBase }) }
    catch (cause) { mountFailure = cause; throw cause }
    if (typeof dispose !== "function") throw error("register_view", "Extension must return view disposer", [{ extension_id: extensionId }])
    if (switchLifecycle !== "retain" && switchLifecycle !== "dispose")
      throw error("register_view", "Invalid extension switch lifecycle")
    registered = { id: extensionId, dispose, switchLifecycle }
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
    if (!registered || registered.switchLifecycle !== "retain") return false
    if (retained.has(registered.id))
      throw error("park_view", "An extension already owns a retained outlet",
        [{ extension_id: registered.id }])
    const outlet = document.getElementById(runtimeId)
    if (!outlet) return false
    const container = document.createElement("div")
    container.hidden = true
    container.id = runtimeId + "-retained-" + registered.id
    document.body.append(container)
    outlet.id = runtimeId + "-parked-" + registered.id
    outlet.hidden = true
    container.append(outlet)
    retained.set(registered.id, { registered, outlet, container, stylesheet, script, assetBase })
    registered = null; expected = null; stylesheet = null; script = null; assetBase = ""
    return true
  }
  const restore = (id: string, placeholder: HTMLElement): HTMLElement | null => {
    const old = retained.get(id)
    if (!old) return null
    clear()
    retained.delete(id)
    old.outlet.id = runtimeId
    old.outlet.hidden = false
    placeholder.replaceWith(old.outlet)
    old.container.remove()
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
        old.outlet.remove(); old.container.remove()
      }
    }
  }
  return {
    register,
    clear,
    park,
    restore,
    disposeRetained,
    isRetained: (id: string) => retained.has(id),
    switchLifecycle: () => registered?.switchLifecycle ?? "dispose",
    current: () => registered?.id ?? null,
    accepts: (id: string) => expected === id,
    async mount(extensionId: string, assetUrl: string, scriptName: string, styleName: string) {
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
