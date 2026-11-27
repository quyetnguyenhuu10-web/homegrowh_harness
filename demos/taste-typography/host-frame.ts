import { installHostLayoutOwner } from "../../host/renderer/src/host_panel_layout.owner.js";
import { installNavigationHistoryOwner } from "../../host/renderer/src/navigation_history.owner.js";

// Keep diagnostic evidence for mock API gaps rather than treating them as a
// production UI defect. No production bridge file is changed.
const mockDesktop = (window as typeof window & { desktop?: {
  request: (request: {method:string}) => Promise<{error?: {message?:string}}>
} }).desktop;
if (mockDesktop?.request) {
  const originalRequest = mockDesktop.request.bind(mockDesktop);
  mockDesktop.request = async request => {
    // Production now asks for extension deploy approvals, but the older
    // browser-only mock predates this read-only list request.
    if (request.method === "extension_deploy_pending")
      return {value:[],error:null} as Awaited<ReturnType<typeof originalRequest>>;
    const response = await originalRequest(request);
    if (response?.error?.message === "Unsupported request in UI preview") {
      document.documentElement.dataset.demoUnsupportedRequest = request.method;
      console.warn("Preview mock missing method:", request.method);
    }
    return response;
  };
}

/**
 * Demo-only adapter: the source bridge mounts the REAL Chat Workspace into a
 * minimal shell; fill the missing Host-owned outlets with the SAME hierarchy
 * as createHostShell() in desktop_preload.public.ts.
 *
 * Do not write production or mount a second synthetic header/extension rail.
 */
function mount() {
  const shell = document.getElementById("hh-host-shell");
  if (!shell || document.getElementById("hh-host-panel")) return false;
  shell.className = "hh-host-layout";
  shell.dataset.rightPanelOpen = "true";
  // The exact production Host history owner paints the titlebar buttons.
  const titlebar = document.querySelector<HTMLElement>(".desktop-titlebar");
  const history = titlebar ? installNavigationHistoryOwner(titlebar) : null;
  const desktopNative = (window as typeof window & {desktopNative?: {
    navigationVisit: (location: {view:"home"|"mcp"|"personalization",conversationId:string}) => void;
    setNavigationHandler: (navigate:(location:{view:"home"|"mcp"|"personalization",conversationId:string})=>Promise<void>)=>()=>void;
    navigationForgetConversation: (id:string)=>void;
  }}).desktopNative;
  if (history && desktopNative) {
    desktopNative.navigationVisit = history.visit;
    desktopNative.setNavigationHandler = history.setNavigateHandler;
    desktopNative.navigationForgetConversation = history.forgetConversation;
  }
  shell.insertAdjacentHTML("beforeend", `
    <div class="hh-right-panel-slot" id="hh-host-panel" aria-label="Plugin Right Panel"
      data-panel-phase="ready" data-rail-visible="false" data-shell-open="true">
      <div class="extension-workspace">
        <header class="hh-right-panel-header">
          <div id="hh-extension-tabs" class="hh-extension-tabs" role="tablist" aria-label="Extension tabs">
            <div class="hh-extension-tab" data-active="true">
              <button type="button" class="hh-extension-tab-select" data-demo-tab="github" role="tab" aria-selected="true">
                <span class="hh-extension-tab-title"><span class="hh-extension-tab-title-text">Git</span></span>
              </button>
            </div>
            <div class="hh-extension-tab" data-active="false">
              <button type="button" class="hh-extension-tab-select" data-demo-tab="browser" role="tab" aria-selected="false">
                <span class="hh-extension-tab-title"><span class="hh-extension-tab-title-text">Browser</span></span>
              </button>
            </div>
          </div>
          <button id="hh-host-right-toggle" type="button" class="hh-right-panel-toggle"
            aria-label="Đóng Right Panel" aria-expanded="true" aria-pressed="true" title="Right Panel">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect x="3" y="3" width="18" height="18" rx="2"/><path d="M15 3v18"/>
            </svg>
          </button>
        </header>
        <div id="hh-extension-content" class="extension-content">
          <section id="hh-extension-view" class="host-contributed-view">
            <iframe id="demo-github-view" src="/github/index.html" title="GitHubChanges original component" loading="eager"></iframe>
            <iframe id="demo-browser-view" src="/browser/index.html" title="Browser original component" loading="eager" hidden></iframe>
          </section>
        </div>
        <nav id="hh-extension-rail" class="extension-rail" aria-label="Extensions" hidden></nav>
      </div>
    </div>
    <div class="hh-right-panel-split" id="hh-host-panel-split" role="separator"
      aria-label="Thay đổi độ rộng Extensions" aria-orientation="vertical" tabindex="0">
      <span class="hh-right-panel-split-line" aria-hidden="true"></span>
    </div>`);
  // Production owner calculates and persists width; controls the *same* shell.
  const disposeLayout = installHostLayoutOwner(shell);
  const panel = document.getElementById("hh-host-panel")!;
  const toggle = document.getElementById("hh-host-right-toggle") as HTMLButtonElement;
  const tabs = [...panel.querySelectorAll<HTMLButtonElement>("[data-demo-tab]")];
  const github = document.getElementById("demo-github-view") as HTMLIFrameElement;
  const browser = document.getElementById("demo-browser-view") as HTMLIFrameElement;
  function openPanel(open: boolean) {
    panel.dataset.shellOpen = String(open);
    shell!.dataset.rightPanelOpen = String(open);
    toggle.setAttribute("aria-pressed", String(open));
    toggle.setAttribute("aria-expanded", String(open));
    toggle.setAttribute("aria-label", open ? "Đóng Right Panel" : "Mở Right Panel");
  }
  toggle.addEventListener("click", () => openPanel(panel.dataset.shellOpen !== "true"));
  for (const tab of tabs) tab.addEventListener("click", () => {
    const active = tab.dataset.demoTab!;
    for (const button of tabs) {
      const selected = button === tab;
      button.parentElement!.dataset.active = String(selected);
      button.setAttribute("aria-selected", String(selected));
    }
    github.hidden = active !== "github";
    browser.hidden = active !== "browser";
    openPanel(true);
  });
  const forwardMode = (mode: "original" | "taste") => {
    document.documentElement.dataset.mode = mode;
    for (const frame of [github,browser])
      frame.contentWindow?.postMessage({ type:"taste-typography-mode", mode }, location.origin);
  };
  window.addEventListener("message", event => {
    if (event.origin !== location.origin || event.source !== parent) return;
    if (event.data?.type !== "taste-typography-mode") return;
    if (event.data.mode !== "original" && event.data.mode !== "taste") return;
    forwardMode(event.data.mode);
  });
  for (const child of [github,browser]) child.addEventListener("load", () =>
    child.contentWindow?.postMessage({type:"taste-typography-mode",
      mode:document.documentElement.dataset.mode || "taste"},location.origin));
  window.addEventListener("unload", () => {disposeLayout();history?.dispose();}, {once:true});
  return true;
}
// The standalone Chat Workspace bridge inserts #hh-host-shell synchronously on
// DOMContentLoaded. Observe it instead of racing its initialization.
const observer = new MutationObserver(() => {
  if (mount()) observer.disconnect();
});
observer.observe(document, {childList:true,subtree:true});
if (document.readyState !== "loading") mount();
