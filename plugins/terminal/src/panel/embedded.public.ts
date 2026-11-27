import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { terminalError } from "../error.js";

import type { TerminalTab } from "./panel.contract.js";
import type { EmbeddedViewContribution } from "@hh/desktop-protocol";
type ActiveRepository = { conversationId: string | null; repositoryPath: string };
type TerminalRegistry = {
  register(contribution: EmbeddedViewContribution): void;
  registerBuffer(extensionId: string, receive: (value: ActiveRepository | null) => void): () => void;
  activateTabs(extensionId: string): void;
};

declare global { interface Window { hostViewRegistry: TerminalRegistry } }
const contribution: EmbeddedViewContribution = {
  extensionId: "terminal", viewIds: ["terminal.panel"], switchLifecycle: "dispose", tabMode: "independent",
  mount({ runtimeId, assetBase }) {
    const outlet = document.getElementById(runtimeId);
    if (!outlet || !assetBase) throw new Error("Terminal outlet or asset origin is missing");
    // Host tabs are independent pages; each page may itself contain multiple
    // PowerShell tabs. The Host owns page keys, the extension owns every PTY.
    const pages = new Map<number, { root: HTMLElement; dispose(): void }>();
    let destroyed = false, selectedKey: number | null = null;
    let activeRepositoryPath: string | null = null;
    let selectionMissing = false;
    const direct = document.body?.hasAttribute("data-hh-direct");
    const unregister = direct ? (()=>{}) : window.hostViewRegistry?.registerBuffer("terminal", value => {
      activeRepositoryPath = value?.repositoryPath ?? null;
      selectionMissing = value === null;
    }) ?? (()=>{});
    function createPage(hostTabKey: number) {
    const root = document.createElement("section");
    root.className = "hh-terminal";
    root.setAttribute("aria-label", "Terminal PowerShell");
    root.innerHTML = '<header class="hh-terminal-header"><div class="hh-terminal-tabs" role="tablist" aria-label="Terminal tabs"></div><button class="hh-terminal-add" type="button" title="Mở terminal mới" aria-label="Mở terminal mới">+</button><button class="hh-terminal-clear" type="button" title="Xóa màn hình" aria-label="Xóa màn hình">⌧</button></header><div class="hh-terminal-status" role="status">PowerShell · ConPTY</div><div class="hh-terminal-views"></div><div class="hh-terminal-empty" hidden>Chưa có terminal.<button type="button">Mở PowerShell</button></div><details class="hh-terminal-error" hidden><summary>Lỗi terminal</summary><pre></pre></details>';
    outlet!.append(root);
    const tabsHost = root.querySelector(".hh-terminal-tabs")!;
    const views = root.querySelector(".hh-terminal-views")!;
    const status = root.querySelector(".hh-terminal-status")!;
    const empty = root.querySelector<HTMLElement>(".hh-terminal-empty")!;
    const errorBox = root.querySelector<HTMLDetailsElement>(".hh-terminal-error")!;
    const tabs: TerminalTab[] = [];
    let active: TerminalTab | null = null, disposed = false, counter = 0, frame = 0;
    const report = (error: unknown) => {
      if (disposed) return;
      errorBox.hidden = false; errorBox.open = true;
      errorBox.querySelector("pre")!.textContent = JSON.stringify(terminalError("panel", error), null, 2);
    };
    function fit() {
      if (disposed || frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (!active || active.closed || active.viewport.getBoundingClientRect().width < 20 || active.viewport.getBoundingClientRect().height < 20) return;
        active.fit.fit();
        if (active.ready && active.terminal.cols > 0 && active.terminal.rows > 0) send(active, { type: "resize", cols: active.terminal.cols, rows: active.terminal.rows });
      });
    }
    function send(tab: TerminalTab, message: unknown) {
      if (tab.closed || tab.failed) return;
      const body = JSON.stringify(message), bytes = new TextEncoder().encode(body).length;
      tab.queuedBytes += bytes;
      if (tab.queuedBytes > 256 * 1024) { tab.failed = true; report(new RangeError("Terminal input queue exceeded limit")); tab.controller.abort(); return; }
      // One queue owns ordering for create, attach, input, resize and consumed-output ACK.
      tab.queue = tab.queue.then(async () => {
        if (tab.closed || tab.failed) return undefined;
        const response = await fetch(tab.messageUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body, signal: tab.controller.signal });
        if (!response.ok) { const result: unknown = await response.json(); throw result && typeof result === "object" && "error" in result ? result.error : new Error(`Terminal HTTP ${response.status}`); }
        return undefined;
      }).catch((cause: unknown) => { if (!tab.closed && !disposed && !tab.failed) { tab.failed = true; report(cause); tab.controller.abort(); disconnected(tab); } }).finally(() => { tab.queuedBytes -= bytes; });
    }
    function disconnected(tab: TerminalTab) {
      if (disposed || tab.closed || tab.exited) return;
      tab.ready = false; tab.status = "Đã ngắt kết nối";
      tab.terminal.write("\r\n\x1b[90m[Terminal disconnected — mở tab mới để bắt đầu lại]\x1b[0m\r\n");
      if (active === tab) status.textContent = tab.status;
    }
    function activate(tab: TerminalTab, focus = true) {
      active = tab;
      for (const candidate of tabs) {
        const selected = candidate === tab;
        candidate.button.setAttribute("aria-selected", String(selected));
        candidate.button.tabIndex = selected ? 0 : -1;
        candidate.item.classList.toggle("is-active", selected);
        candidate.viewport.hidden = !selected;
      }
      status.textContent = tab.status; fit();
      if (focus) tab.terminal.focus();
    }
    function remove(tab: TerminalTab) {
      if (tab.closed) return;
      tab.closed = true; tab.controller.abort(); tab.terminal.dispose(); tab.viewport.remove(); tab.item.remove();
      const index = tabs.indexOf(tab); tabs.splice(index, 1);
      if (active === tab) { active = null; const next = tabs[index] ?? tabs[index - 1]; if (next) activate(next); }
      empty.hidden = tabs.length > 0;
      if (!tabs.length) status.textContent = "PowerShell · ConPTY";
    }
    function create() {
      if (disposed || tabs.length >= 16) return;
      if (selectionMissing) { empty.hidden = tabs.length > 0; report(Error("Chưa chọn repository")); return; }
      const number = ++counter;
      const item = document.createElement("div"); item.className = "hh-terminal-tab";
      const button = document.createElement("button"); button.type = "button"; button.setAttribute("role", "tab");
      button.textContent = `›_ PowerShell ${number}`;
      const close = document.createElement("button"); close.type = "button"; close.textContent = "×"; close.className = "hh-terminal-tab-close"; close.setAttribute("aria-label", `Đóng terminal ${number}`);
      item.append(button, close); tabsHost.append(item);
      const viewport = document.createElement("div"); viewport.className = "hh-terminal-viewport";
      viewport.setAttribute("role", "tabpanel");
      button.id = `${runtimeId}-host-${hostTabKey}-terminal-tab-${number}`; viewport.id = button.id + "-panel";
      button.setAttribute("aria-controls", viewport.id); viewport.setAttribute("aria-labelledby", button.id);
      views.append(viewport);
      const terminal = new Terminal({ allowProposedApi: false, convertEol: false, cursorBlink: true, cursorStyle: "bar", fontFamily: '"Cascadia Mono", "Cascadia Code", Consolas, monospace', fontSize: 13, lineHeight: 1.18, scrollback: 5000, theme: { background: "#101010", foreground: "#d8d8d8", cursor: "#d8d8d8", selectionBackground: "#3c4a5a" } });
      const addon = new FitAddon(); terminal.loadAddon(addon);
      const id = crypto.randomUUID();
      const streamUrl = new URL("stream/" + id, assetBase).href;
      const controller = new AbortController();
      // Capture the repository when the user creates this terminal. A later
      // buffer notification must never move an already-created shell.
      const repositoryPath = activeRepositoryPath;
      const tab: TerminalTab = { terminal, fit: addon, viewport, item, button, controller, messageUrl: new URL("message/" + id, assetBase).href, queue: Promise.resolve(), queuedBytes: 0, failed: false, ready: false, exited: false, closed: false, status: "Đang mở PowerShell…" };
      tabs.push(tab); empty.hidden = true;
      terminal.open(viewport); activate(tab, false);
      button.onclick = () => activate(tab);
      button.onkeydown = event => {
        const index = tabs.indexOf(tab);
        const target = event.key === "ArrowRight" ? tabs[(index + 1) % tabs.length] : event.key === "ArrowLeft" ? tabs[(index + tabs.length - 1) % tabs.length] : event.key === "Home" ? tabs[0] : event.key === "End" ? tabs.at(-1) : null;
        if (target) { event.preventDefault(); activate(target, false); target.button.focus(); }
      };
      close.onclick = () => remove(tab);
      terminal.onData((data: string) => { if (tab.ready && !tab.exited) send(tab, { type: "write", data }); });
      terminal.onBinary((data: string) => { if (tab.ready && !tab.exited) send(tab, { type: "write", data }); });
      const receive = (message: unknown) => {
        if (disposed || tab.closed) return;
        try {
          if (!message || typeof message !== "object" || !("type" in message)) throw new TypeError("Invalid terminal message");
          if (message.type === "ready" && "cwd" in message && typeof message.cwd === "string") {
            tab.ready = true; tab.status = message.cwd;
            button.title = message.cwd; send(tab, { type: "attach" }); fit();
            if (active === tab) { status.textContent = tab.status; terminal.focus(); }
          } else if (message.type === "data" && "data" in message && typeof message.data === "string" && "seq" in message && typeof message.seq === "number") {
            // Acknowledge only after xterm has consumed this exact output frame.
            terminal.write(message.data, () => send(tab, { type: "ack", seq: message.seq }));
          } else if (message.type === "exit" && "exitCode" in message && typeof message.exitCode === "number") {
            tab.exited = true; tab.status = `Đã thoát (${message.exitCode})`;
            terminal.write(`\r\n\x1b[90m[PowerShell exited with code ${message.exitCode}]\x1b[0m\r\n`);
            if (active === tab) status.textContent = tab.status;
          } else if (message.type === "error" && "error" in message) report(message.error);
          else throw new TypeError("Unknown terminal frame");
        } catch (cause) { report({ source: "terminal_ui", operation: "message", type: "protocol_error", message: String(cause), data: [], causes: [] }); }
      };
      void (async () => {
        try {
          const response = await fetch(streamUrl, { signal: controller.signal });
          if (!response.ok || !response.body) throw new Error(`Terminal stream HTTP ${response.status}`);
          if (disposed || tab.closed) return;
          if (viewport.getBoundingClientRect().width > 20) addon.fit();
          send(tab, { type: "create", cols: terminal.cols, rows: terminal.rows,
            ...(repositoryPath ? { repositoryPath } : {}) });
          const reader = response.body.getReader();
          const decoder = new TextDecoder(); let buffered = "";
          try {
            for (;;) {
              if (tab.closed || disposed) break;
              const chunk = await reader.read();
              if (chunk.done) break;
              buffered += decoder.decode(chunk.value, { stream: true });
              let index: number;
              while ((index = buffered.indexOf("\n")) >= 0) {
                const line = buffered.slice(0, index); buffered = buffered.slice(index + 1);
                const message: unknown = JSON.parse(line); receive(message);
              }
              if (buffered.length > 2 * 1024 * 1024) throw new RangeError("Terminal stream frame exceeded limit");
            }
          } finally { reader.releaseLock(); }
          disconnected(tab);
        } catch (cause) { if (!disposed && !tab.closed && !tab.failed) { report(cause); tab.failed = true; controller.abort(); disconnected(tab); } }
      })();
    }
    root.querySelector<HTMLButtonElement>(".hh-terminal-add")!.onclick = create;
    root.querySelector<HTMLButtonElement>(".hh-terminal-empty button")!.onclick = create;
    root.querySelector<HTMLButtonElement>(".hh-terminal-clear")!.onclick = () => { active?.terminal.clear(); active?.terminal.focus(); };
    const observer = new ResizeObserver(fit); observer.observe(root); observer.observe(views);
    create();
    return { root, dispose: () => {
      if (disposed) return; disposed = true;
      cancelAnimationFrame(frame); observer.disconnect();
      for (const tab of [...tabs]) remove(tab);
      root.remove();
    } };
    }
    const activatePage = (key: number) => {
      if (destroyed) return;
      let page = pages.get(key);
      if (!page) { page = createPage(key); pages.set(key, page); }
      selectedKey = key;
      for (const [id, candidate] of pages) {
        candidate.root.hidden = id !== key;
        candidate.root.inert = id !== key;
      }
    };
    const command = (event: Event) => {
      const detail = (event as CustomEvent<{ extensionId: string; tabKey: number; action: string }>).detail;
      if (destroyed || !detail || detail.extensionId !== "terminal" ||
        !Number.isSafeInteger(detail.tabKey) || detail.tabKey < 1) return;
      if (detail.action === "close") {
        const page = pages.get(detail.tabKey);
        if (page) { pages.delete(detail.tabKey); page.dispose(); }
        if (selectedKey === detail.tabKey) selectedKey = null;
      } else if (detail.action === "open" || detail.action === "activate") {
        activatePage(detail.tabKey);
      }
    };
    window.addEventListener("hh:extension-tab-command", command);
    // The initial Host activation may predate embedded.js registration.
    if (document.body?.hasAttribute("data-hh-direct")) activatePage(1);
    else window.hostViewRegistry.activateTabs("terminal");
    return () => {
      if (destroyed) return;
      destroyed = true;
      window.removeEventListener("hh:extension-tab-command", command);
      unregister();
      for (const page of pages.values()) page.dispose();
      pages.clear();
    };
  }
}
if (document.body?.hasAttribute("data-hh-direct")) {
  const dispose = contribution.mount({runtimeId:"hh-extension-view",slotIds:{},assetBase:new URL("./",location.href).href});
  window.addEventListener("pagehide",dispose,{once:true});
} else window.hostViewRegistry?.register(contribution)
