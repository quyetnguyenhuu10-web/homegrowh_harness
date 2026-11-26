import type { EmbeddedViewContext, EmbeddedViewContribution, ProtocolError } from "@hh/desktop-protocol/types"
// oxlint-disable-next-line import/no-unassigned-import -- inexpensive independently loaded workspace boot
import "./embedded.css"

declare const __CHAT_WORKSPACE_BOOT__: string
declare global {
  interface Window {
    hostViewRegistry: { register(contribution: EmbeddedViewContribution): void }
    hhChatWorkspaceRuntime?: {
      mount(frame: HTMLElement, context: EmbeddedViewContext, ready: () => void): () => void
    }
  }
}

/** The embedded panel owns only the Host-granted outlet lifecycle. The actual
 * independent browser Public entry supplies its canonical error normalizer;
 * asset failures still retain full six-field native/JS cause metadata. */
export function registerEmbeddedWorkspacePanel(
  normalize_error: (cause: unknown, context: { source: string; operation: string }) => ProtocolError,
) {
window.hostViewRegistry.register({
  extensionId: "chat-workspace",
  viewIds: ["workspace.rail", "workspace.navigation", "workspace.chat",
    "workspace.application", "workspace.topbar"],
  language: { setLocale(locale) {
    window.dispatchEvent(new CustomEvent("hh:host-language", { detail: { locale } }))
  } },
  mount(context) {
    const { runtimeId, slotIds, assetBase } = context
    const outlet = document.getElementById(runtimeId)
    const required = runtimeId === "hh-host-workspace-content"
      ? ["rail", "navigation", "chat", "application",
          "applicationNavigation", "applicationMain", "applicationOverlay"] : []
    if (!outlet || !slotIds.topbar || !document.getElementById(slotIds.topbar)
      || required.some(name => !slotIds[name] || !document.getElementById(slotIds[name]!)))
      throw { source: "chat_workspace", operation: "mount", type: "state_error",
        message: "Host-granted workspace panel outlets are missing",
        data: [{ runtime_id: runtimeId, slot_ids: slotIds }], causes: [] }
    outlet.innerHTML = '<div class="hh-chat-embedded"><div id="hh-chat-plugin-root"></div>' +
      '<div class="hh-chat-workspace-boot" role="status" aria-label="Đang tải Chat Workspace">' + __CHAT_WORKSPACE_BOOT__ + '</div></div>'
    const frame = outlet.querySelector<HTMLElement>(".hh-chat-embedded")!
    const boot = frame.querySelector<HTMLElement>(".hh-chat-workspace-boot")!
    let disposed = false, first = 0, second = 0
    let disposeUi: (() => void) | undefined
    let script: HTMLScriptElement | undefined, style: HTMLLinkElement | undefined
    const failed = (asset: string, cause?: unknown) => {
      if (disposed) return
      const issue = { source: "chat_workspace", operation: "load_embedded", type: "dependency_error",
        message: "Workspace UI asset could not load", data: [{ asset, plugin_id: "chat-workspace" }],
        causes: cause === undefined ? [] : [normalize_error(cause, { source: "chat_workspace", operation: "mount_embedded" })] }
      boot.setAttribute("role", "alert"); boot.textContent = JSON.stringify(issue, null, 2)
      document.documentElement.dataset.desktopStartupError = "true"
    }
    const load = () => {
      if (disposed) return
      let cssReady = false, jsReady = false
      const mount = () => {
        if (disposed || !cssReady || !jsReady) return
        if (!window.hhChatWorkspaceRuntime) { failed("runtime.public.js registration"); return }
        try { disposeUi = window.hhChatWorkspaceRuntime.mount(frame, context, () => { if (!disposed) boot.remove() }) }
        catch (cause) { failed("runtime.public.js mount", cause) }
      }
      style = document.createElement("link"); style.rel = "stylesheet"
      style.href = new URL("runtime.public.css", assetBase).href
      style.addEventListener("load", () => { cssReady = true; mount() }, { once: true })
      style.addEventListener("error", () => failed(style!.href), { once: true })
      script = document.createElement("script"); script.type = "module"
      script.src = new URL("runtime.public.js", assetBase).href
      script.addEventListener("load", () => { jsReady = true; mount() }, { once: true })
      script.addEventListener("error", () => failed(script!.src), { once: true })
      document.head.append(style, script)
    }
    first = requestAnimationFrame(() => { second = requestAnimationFrame(load) })
    return () => {
      disposed = true; cancelAnimationFrame(first); cancelAnimationFrame(second)
      disposeUi?.(); script?.remove(); style?.remove(); outlet.replaceChildren()
    }
  },
})
}
