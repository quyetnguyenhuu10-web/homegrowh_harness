"use strict";
(() => {
  const $ = selector => document.querySelector(selector);
  const $$ = selector => [...document.querySelectorAll(selector)];
  const frame = $("#workspace");
  const frames = $$("iframe");
  const files = [
    { id: "tabs", name: "extension_tabs.css", path: "host/renderer/src/extension_tabs.css", lang: "CSS" },
    { id: "rail", name: "home_rail.css", path: "package/chat-ui-react/src/presentation/navigation/home_rail.css", lang: "CSS" },
    { id: "browser", name: "embedded.ts", path: "plugins/browser/src/panel/embedded.ts", lang: "TypeScript" },
    { id: "chat", name: "theme.css", path: "package/chat-ui-react/src/presentation/chat_container/theme.css", lang: "CSS" },
    { id: "review", name: "changes.public.tsx", path: "plugins/github/src/changes/changes.public.tsx", lang: "TSX" },
    { id: "shell", name: "desktop_shell.css", path: "host/renderer/src/desktop_shell.css", lang: "CSS" },
  ];
  const fileById = new Map(files.map(file => [file.id, file]));
  let mode = "taste";
  let current = "tabs";
  let sequence = 0;
  let showSessions = false;
  let reviewOpen = innerWidth > 1540;
  let results = [];
  let selection = 0;
  const workbench = $("#workbench");
  const editor = $("#source");
  const logs = $("#output-log");
  const addLog = (message, good = true) => {
    const el = document.createElement("div");
    if (good) el.style.color = "#a8c7ba";
    el.textContent = message;
    logs.append(el);
    logs.scrollTop = logs.scrollHeight;
  };
  addLog("Preview only. Real components, read-only source, simulated plugin data.");
  function transmit() {
    frames.forEach(target => target.contentWindow?.postMessage({
      type: "taste-typography-mode", mode,
    }, location.origin));
    frame.contentWindow?.postMessage({ type: "ide-layout", showSessions }, location.origin);
  }
  frames.forEach(target => target.addEventListener("load", transmit));
  $$("[data-mode]").forEach(button => button.addEventListener("click", () => {
    mode = button.dataset.mode;
    document.documentElement.dataset.mode = mode;
    $$("[data-mode]").forEach(item => {
      const active = item.dataset.mode === mode;
      item.classList.toggle("selected", active);
      item.setAttribute("aria-pressed", String(active));
    });
    transmit();
  }));
  function setReview(open) {
    reviewOpen = open;
    workbench.classList.toggle("review-closed", !open);
    $("#toggle-review").setAttribute("aria-pressed", String(open));
  }
  setReview(reviewOpen);
  $("#toggle-review").addEventListener("click", () => setReview(!reviewOpen));
  $("#close-review").addEventListener("click", () => setReview(false));
  function setAgent() {
    if (matchMedia("(max-width: 980px)").matches) {
      const visible = $("#ide").classList.toggle("show-agent");
      $("#toggle-agent").setAttribute("aria-pressed", String(visible));
    } else {
      showSessions = !showSessions;
      $("#toggle-agent").setAttribute("aria-pressed", String(showSessions));
      transmit();
    }
  }
  $("#toggle-agent").addEventListener("click", setAgent);
  function plugin(id) {
    $$("[data-plugin]").forEach(button => {
      const active = button.dataset.plugin === id;
      button.setAttribute("aria-selected", String(active));
      button.closest(".hh-extension-tab")?.setAttribute("data-active", String(active));
    });
    $$("[data-rail]").forEach(button => button.classList.toggle("on", button.dataset.rail === id));
    for (const target of frames.filter(f => f.id !== "workspace")) target.hidden = target.id !== id;
    setReview(true);
  }
  $$("[data-plugin]").forEach(button => button.addEventListener("click", () => plugin(button.dataset.plugin)));
  $$("[data-rail]").forEach(button => button.addEventListener("click", () => plugin(button.dataset.rail)));
  function showOutput(open) {
    $("#output").hidden = !open;
    $("#toggle-output").setAttribute("aria-pressed", String(open));
  }
  $("#toggle-output").addEventListener("click", () => showOutput($("#output").hidden));
  $("#close-output").addEventListener("click", () => showOutput(false));

  function colorize(source, destination) {
    const pattern = /(\/\/.*$|\/\*.*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|#[0-9a-fA-F]{3,8}\b|\b(?:const|let|import|from|return|function|export|type|interface|void|async|await|if|else|try|catch|class|new|true|false|null|extends|readonly|typeof|throw)\b|\b\d+(?:\.\d+)?(?:px|rem|%)?\b|--[\w-]+(?=:)|[a-z-]+(?=:))/g;
    let end = 0;
    for (const item of source.matchAll(pattern)) {
      if (item.index > end) destination.append(document.createTextNode(source.slice(end, item.index)));
      const value = item[0];
      const span = document.createElement("span");
      span.textContent = value;
      span.className = value.startsWith("//") || value.startsWith("/*") ? "syntax-comment" :
        /^["'`]/.test(value) ? "syntax-string" :
        /^(?:const|let|import|from|return|function|export|type|interface|void|async|await|if|else|try|catch|class|new|true|false|null|extends|readonly|typeof|throw)$/.test(value) ? "syntax-keyword" :
        /^\d/.test(value) ? "syntax-number" : "syntax-property";
      destination.append(span);
      end = item.index + value.length;
    }
    if (end < source.length) destination.append(document.createTextNode(source.slice(end)));
    if (!source) destination.append(document.createTextNode(" "));
  }
  function renderSource(text, file) {
    const fragment = document.createDocumentFragment();
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    if (lines.length > 1 && !lines.at(-1)) lines.pop();
    for (let i = 0; i < lines.length; i++) {
      const row = document.createElement("div");
      row.className = "source-row";
      const number = document.createElement("span");
      number.className = "source-number";
      number.textContent = String(i + 1);
      number.setAttribute("aria-hidden", "true");
      const content = document.createElement("span");
      content.className = "source-text";
      colorize(lines[i], content);
      row.append(number, content);
      fragment.append(row);
    }
    $("#source-lines").replaceChildren(fragment);
    $("#source-loading").hidden = true;
    $("#line-count").textContent = lines.length.toLocaleString("vi-VN") + " dòng";
    $("#file-kind").textContent = file.lang;
    editor.scrollTop = 0;
    editor.scrollLeft = 0;
    addLog("Đã đọc " + file.path + " · " + lines.length + " dòng");
  }
  const tabs = $("#file-tabs");
  function tabFor(file) {
    let tab = tabs.querySelector(`[data-file="${file.id}"]`);
    if (tab) return tab;
    tab = document.createElement("button");
    tab.type = "button"; tab.className = "file-tab"; tab.dataset.file = file.id;
    tab.setAttribute("role", "tab"); tab.setAttribute("aria-selected", "false");
    const icon = document.createElement("span");
    icon.className = file.lang === "CSS" ? "lang-css" : "lang-ts";
    icon.textContent = file.lang === "CSS" ? "#" : "TS";
    tab.append(icon, document.createTextNode(file.name));
    tab.addEventListener("click", () => void openFile(file.id));
    tabs.append(tab);
    return tab;
  }
  async function openFile(id) {
    const file = fileById.get(id);
    if (!file) return;
    current = id;
    const token = ++sequence;
    const tab = tabFor(file);
    $$(".file-tab").forEach(button => {
      const active = button.dataset.file === id;
      button.classList.toggle("selected", active);
      button.setAttribute("aria-selected", String(active));
    });
    tab.scrollIntoView({ block: "nearest", inline: "nearest" });
    $("#active-path").textContent = file.path.replaceAll("/", " / ");
    $("#source-loading").textContent = "Đang đọc " + file.name + "…";
    $("#source-loading").hidden = false;
    $("#source-lines").replaceChildren();
    try {
      const response = await fetch("/source-file/" + encodeURIComponent(id), {cache:"no-store"});
      if (!response.ok) throw Error("HTTP " + response.status);
      const source = await response.text();
      if (token === sequence) renderSource(source, file);
    } catch (error) {
      if (token !== sequence) return;
      $("#source-loading").textContent = "Không thể đọc source: " + (error?.message ?? String(error));
      addLog("Lỗi khi đọc " + file.path, false);
    }
  }
  $$(".file-tab").forEach(tab => tab.addEventListener("click", () => void openFile(tab.dataset.file)));
  void openFile(current);
  $("#copy-file").addEventListener("click", async () => {
    const path = "D:\\homegrowh_harness\\" + fileById.get(current).path.replaceAll("/", "\\");
    try { await navigator.clipboard.writeText(path); addLog("Đã sao chép " + path); }
    catch { addLog("Clipboard không khả dụng trong trình duyệt.", false); }
  });

  const overlay = $("#palette-backdrop");
  const search = $("#palette-input");
  const commands = [
    { name: "> Mở / đóng Output", path: "View", action: () => showOutput($("#output").hidden) },
    { name: "> Mở / đóng Review", path: "View", action: () => setReview(!reviewOpen) },
    { name: "> Agent / Sessions", path: "View", action: setAgent },
  ];
  const closePalette = () => { overlay.hidden = true; search.value = ""; $("#open-files").focus(); };
  function drawResults() {
    const parent = $("#palette-results");
    parent.replaceChildren();
    if (!results.length) {
      const note = document.createElement("p");
      note.className = "palette-empty"; note.textContent = "Không tìm thấy tệp hoặc lệnh"; parent.append(note);
      return;
    }
    results.forEach((result, index) => {
      const button = document.createElement("button");
      button.type = "button"; button.className = "palette-entry"; button.setAttribute("role", "option");
      button.setAttribute("aria-selected", String(index === selection));
      const title = document.createElement("span");
      title.textContent = result.name;
      const path = document.createElement("small");
      path.textContent = result.path;
      button.append(title, path);
      button.addEventListener("click", () => { result.action(); closePalette(); });
      parent.append(button);
    });
  }
  function filter() {
    const query = search.value.trim().toLocaleLowerCase("vi");
    const candidates = query.startsWith(">") ? commands :
      files.map(file => ({name:file.name, path:file.path, action:() => void openFile(file.id)}));
    results = candidates.filter(item => item.name.toLocaleLowerCase("vi").includes(query) ||
      item.path.toLocaleLowerCase("vi").includes(query));
    selection = 0;
    drawResults();
  }
  function openPalette() { overlay.hidden = false; search.value = ""; filter(); search.focus(); }
  $("#open-files").addEventListener("click", openPalette);
  overlay.addEventListener("pointerdown", event => { if (event.target === overlay) closePalette(); });
  search.addEventListener("input", filter);
  search.addEventListener("keydown", event => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!results.length) return;
      selection = (selection + (event.key === "ArrowDown" ? 1 : -1) + results.length) % results.length;
      drawResults();
      $("#palette-results").children[selection]?.scrollIntoView({block:"nearest"});
    }
    if (event.key === "Enter" && results[selection]) {
      event.preventDefault(); results[selection].action(); closePalette();
    }
  });
  addEventListener("keydown", event => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "p") {
      event.preventDefault(); openPalette();
    } else if (event.key === "Escape" && !overlay.hidden) {
      event.preventDefault(); closePalette();
    } else if (event.ctrlKey && event.key === "`") {
      event.preventDefault(); showOutput($("#output").hidden);
    }
  });
  addEventListener("message", event => {
    if (event.origin !== location.origin || !frames.some(f => f.contentWindow === event.source)) return;
    if (event.data?.type === "ide-shortcut" && event.data.command === "palette") openPalette();
  });

  const separator = $("#resize-agent");
  function resize(x) {
    const width = Math.round(Math.max(320, Math.min(900, Math.min(innerWidth - 365, x - workbench.getBoundingClientRect().left))));
    document.documentElement.style.setProperty("--agent-width", width + "px");
    separator.setAttribute("aria-valuenow", String(width));
  }
  separator.addEventListener("pointerdown", event => {
    if (event.button !== 0) return;
    separator.classList.add("is-dragging");
    separator.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  separator.addEventListener("pointermove", event => {
    if (separator.classList.contains("is-dragging")) resize(event.clientX);
  });
  separator.addEventListener("pointerup", () => separator.classList.remove("is-dragging"));
  separator.addEventListener("pointercancel", () => separator.classList.remove("is-dragging"));
  separator.addEventListener("keydown", event => {
    if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
    event.preventDefault();
    resize($("#agent-pane").getBoundingClientRect().width + workbench.getBoundingClientRect().left +
      (event.key === "ArrowRight" ? 24 : -24));
  });
})();
