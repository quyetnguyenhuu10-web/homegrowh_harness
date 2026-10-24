// This adapter must stay independent of React, Git data, and diff renderers.
// It registers the extension synchronously and paints an inexpensive
// skeleton before requesting the separately bundled UI runtime.
import "./boot.css"

type Contribution = {
  extensionId: string
  viewIds: string[]
  switchLifecycle?: "retain" | "dispose"
  mount(context: { runtimeId: string; slotIds: Record<string, string>; assetBase: string }): () => void
}
declare global {
  interface Window {
    hostViewRegistry: {
      register(contribution: Contribution): void
      registerBuffer(id: string, receive: (value: { repositoryPath: string }) => void): () => void
    }
    hhGitPanelRuntime?: { mount(frame: HTMLElement, onInitialStatus: () => void): () => void }
  }
}

window.hostViewRegistry.register({
  extensionId: "github",
  switchLifecycle: "retain",
  viewIds: ["github.toolbar", "github.summary", "github.diff", "github.explorer"],
  mount({ runtimeId, assetBase }) {
    const runtime = document.getElementById(runtimeId)
    if (!runtime) throw Error("Git extension outlet is missing")
    runtime.innerHTML = '<div id="hh-panel-shell" class="git-shell" data-content="split">' +
      '<div id="hh-panel-heading" data-view-id="github.toolbar"></div>' +
      '<div id="hh-panel-summary" data-view-id="github.summary"></div>' +
      '<div id="hh-panel-main" class="github-body">' +
      '<section id="hh-panel-diff" class="git-diff" data-view-id="github.diff" aria-label="Git Diff"></section>' +
      '<div id="hh-panel-divider" role="separator" aria-label="Tree Explorer width" aria-orientation="vertical" tabindex="0"></div>' +
      '<section id="hh-panel-tree" class="git-tree" data-view-id="github.explorer" aria-label="Tree Explorer"></section></div>' +
      '<div id="hh-panel-fallback"></div><div id="hh-panel-overlay"></div>' +
      '<div id="hh-panel-react-root"></div>' +
      '<div id="hh-panel-boot" class="github-panel-boot" role="status" aria-label="Đang tải giao diện Git">' +
      '<div class="github-panel-boot__toolbar"><span></span><span></span></div>' +
      '<div class="github-panel-boot__columns"><div></div><div></div></div></div></div>'
    const frame = runtime.querySelector<HTMLElement>("#hh-panel-shell")!
    const boot = frame.querySelector<HTMLElement>("#hh-panel-boot")!
    const base = assetBase
    if (!base) throw Error("Git extension asset origin is missing")
    frame.dataset.apiBase = base
    let disposed = false
    let firstFrame = 0
    let secondFrame = 0
    let disposeUi: (() => void) | undefined
    let script: HTMLScriptElement | undefined
    let stylesheet: HTMLLinkElement | undefined
    const failure = (message: string) => {
      if (disposed) return
      boot.className = "github-panel-boot github-panel-boot--failed"
      boot.textContent = message
    }
    const load = () => {
      if (disposed) return
      let styleReady = false
      let scriptReady = false
      const mountRuntime = () => {
        if (disposed || !styleReady || !scriptReady) return
        if (!window.hhGitPanelRuntime) { failure("Không thể khởi động giao diện Git"); return }
        try {
          disposeUi = window.hhGitPanelRuntime.mount(frame, () => {
            if (!disposed) boot.remove()
          })
        } catch {
          failure("Không thể khởi động giao diện Git")
        }
      }
      stylesheet = document.createElement("link")
      stylesheet.rel = "stylesheet"
      stylesheet.href = new URL("embedded.runtime.css", base).href
      stylesheet.addEventListener("load", () => { styleReady = true; mountRuntime() }, { once: true })
      stylesheet.addEventListener("error", () => failure("Không thể tải kiểu hiển thị Git"), { once: true })
      document.head.append(stylesheet)
      script = document.createElement("script")
      script.type = "module"
      script.src = new URL("embedded.runtime.js", base).href
      script.addEventListener("load", () => { scriptReady = true; mountRuntime() }, { once: true })
      script.addEventListener("error", () => failure("Không thể tải giao diện Git"), { once: true })
      document.head.append(script)
    }
    // Allow Chromium to paint the light skeleton before evaluating the
    // multi-megabyte React/Pierre diff bundle. No arbitrary time delay.
    firstFrame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(load)
    })
    return () => {
      disposed = true
      cancelAnimationFrame(firstFrame)
      cancelAnimationFrame(secondFrame)
      disposeUi?.()
      script?.remove()
      stylesheet?.remove()
      runtime.replaceChildren()
    }
  },
})
