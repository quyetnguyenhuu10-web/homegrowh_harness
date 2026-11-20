// The original browser extension renderer owns DOM and controls.
// This browser-only host stub cannot navigate the web or invoke Electron IPC.
window.hostViewRegistry = { register(view) {
  if (view.extensionId !== "browser") throw new Error("Only Browser is allowed in this demo outlet");
  view.mount({ runtimeId: "hh-extension-view" });
} };
class DemoWebview extends HTMLElement {
  get src() { return this.getAttribute("src") ?? ""; }
  set src(value) {
    this.setAttribute("src", value);
    queueMicrotask(() => this.dispatchEvent(new Event("did-stop-loading")));
  }
  canGoBack() { return false; }
  canGoForward() { return false; }
  goBack() { }
  goForward() { }
  reload() { }
  getTitle() { return "Browser — demo"; }
  connectedCallback() {
    this.style.display = "grid";
    this.style.placeItems = "center";
    this.style.color = "#999";
    this.textContent = "WebView Electron không chạy trong demo trình duyệt.";
    queueMicrotask(() => this.dispatchEvent(Object.assign(new Event("did-stop-loading"), {})));
  }
}
// "webview" has no hyphen, so it cannot legally be registered as a Custom
// Element. Intercept ONLY the fake guest creation in this isolated iframe.
customElements.define("demo-webview", DemoWebview);
const nativeCreateElement = document.createElement.bind(document);
document.createElement = (name, options) => nativeCreateElement(
  name.toLowerCase() === "webview" ? "demo-webview" : name, options);
