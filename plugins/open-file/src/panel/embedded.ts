import type { OpenFileMountContext, OpenFilePanelLanguage } from "./embedded.contract.js"
import "./boot.css"
declare global {
  interface Window {
    hostViewRegistry: {
      register(value: { extensionId: string; viewIds: string[]; switchLifecycle: "dispose"; tabMode?: "independent";
        language: OpenFilePanelLanguage["language"]; mount(context: OpenFileMountContext): () => void }): void
      registerBuffer(id: string, receive: (value: { repositoryPath: string } | null) => void): () => void
      activateTabs?(extensionId: string): void
    }
    hhOpenFileRuntime?: { mount(element: HTMLElement, base: string): () => void }
  }
}
/** Only registration and DOM mount semantics live in this private adapter.
 * Public entry chooses the language implementation once per browser runtime. */
export function registerOpenFilePanel(locale: OpenFilePanelLanguage): void {
const contribution: Parameters<Window["hostViewRegistry"]["register"]>[0] = {
  extensionId: "open-file", viewIds: ["open-file.content", "open-file.explorer"],
  switchLifecycle: "dispose", tabMode: "independent",
  language: locale.language,
  mount({ runtimeId, assetBase }) {
    const outlet = document.getElementById(runtimeId)
    if (!outlet || !assetBase) throw Error("Open File outlet or asset origin is missing")
    const shell = document.createElement("div")
    shell.className = "of-shell"
    shell.innerHTML = '<div class="of-boot" role="status" aria-label="Đang tải…">' +
      '<div class="of-boot-toolbar"><span></span></div><div class="of-boot-columns">' +
      '<div class="of-boot-content">' + '<span></span>'.repeat(14) + '</div>' +
      '<div class="of-boot-tree">' + '<span></span>'.repeat(11) + '</div></div></div>'
    outlet.append(shell)
    const languageDispose = locale.attach(shell)
    let disposed = false
    let disposeUi: (() => void) | undefined
    let frame2 = 0
    const fail = () => { if (!disposed) { shell.textContent = locale.translate("bootError"); shell.setAttribute("role", "alert") } }
    const stylesheet = document.createElement("link")
    stylesheet.rel = "stylesheet"
    stylesheet.href = new URL("embedded.runtime.css", assetBase).href
    let styleReady = false
    let scriptReady = false
    const mount = () => {
      if (disposed || !styleReady || !scriptReady) return
      try {
        if (!window.hhOpenFileRuntime) throw Error("Open File runtime is missing")
        disposeUi = window.hhOpenFileRuntime.mount(shell, assetBase)
      } catch { fail() }
    }
    stylesheet.onload = () => { styleReady = true; mount() }
    stylesheet.onerror = fail
    const script = document.createElement("script")
    script.type = "module"
    script.src = new URL("embedded.runtime.js", assetBase).href
    script.onload = () => { scriptReady = true; mount() }
    script.onerror = fail
    const frame1 = requestAnimationFrame(() => { frame2 = requestAnimationFrame(() => {
      if (!disposed) document.head.append(stylesheet, script)
    }) })
    return () => {
      if (disposed) return
      disposed = true
      cancelAnimationFrame(frame1); cancelAnimationFrame(frame2)
      script.onload = script.onerror = stylesheet.onload = stylesheet.onerror = null
      disposeUi?.(); languageDispose()
      script.remove(); stylesheet.remove(); shell.remove()
    }
  },
}
if (document.body?.hasAttribute("data-hh-direct")) {
  const dispose = contribution.mount({runtimeId:"hh-extension-view",assetBase:new URL("./",location.href).href});
  window.addEventListener("pagehide",dispose,{once:true});
} else window.hostViewRegistry?.register(contribution)

}
