"use strict";
(() => {
  const $ = (selector) => document.querySelector(selector);
  const $$ = (selector) => [...document.querySelectorAll(selector)];
  const app = $("#app");
  const transcript = $("#transcript");
  function setMode(mode) {
    if (mode !== "taste" && mode !== "original") return;
    document.documentElement.dataset.mode = mode;
    $$(".preview-mode").forEach(button => {
      const active = button.dataset.setMode === mode;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    });
    $("#preview-note").textContent = mode === "taste"
      ? "Chỉ đổi cỡ chữ và màu chữ"
      : "Cỡ chữ và màu chữ tham chiếu gốc";
  }
  $$("[data-set-mode]").forEach(btn => btn.addEventListener("click", () => setMode(btn.dataset.setMode)));
  $("#toggle-nav").addEventListener("click", () => app.classList.toggle("nav-hidden"));
  function setRight(open) {
    app.classList.toggle("right-hidden", !open);
    $("#toggle-right").setAttribute("aria-expanded", String(open));
  }
  $("#toggle-right").addEventListener("click", () => setRight(app.classList.contains("right-hidden")));
  $("#right-close").addEventListener("click", () => setRight(false));
  const overview = $("#overview");
  function setOverview(open) {
    overview.hidden = !open;
    $("#toggle-overview").setAttribute("aria-expanded", String(open));
  }
  $("#toggle-overview").addEventListener("click", () => setOverview(overview.hidden));
  $("#close-overview").addEventListener("click", () => setOverview(false));
  $("#toggle-search").addEventListener("click", () => {
    const input = $("#nav-search");
    input.hidden = !input.hidden;
    if (!input.hidden) input.focus();
    else { input.value = ""; filterConversations(""); }
  });
  function filterConversations(query) {
    $$("[data-conversation]").forEach(button => {
      button.hidden = !button.dataset.conversation.toLocaleLowerCase("vi").includes(query.toLocaleLowerCase("vi"));
    });
  }
  $("#nav-search").addEventListener("input", e => filterConversations(e.target.value.trim()));
  function selectConversation(button) {
    $$(".conversation").forEach(row => row.classList.toggle("active", row === button));
    $("#chat-title").textContent = button.dataset.conversation;
  }
  $$("[data-conversation]").forEach(button => button.addEventListener("click", () => selectConversation(button)));
  $("#new-conversation").addEventListener("click", () => {
    $$(".conversation").forEach(row => row.classList.remove("active"));
    $("#chat-title").textContent = "Hội thoại mới · Demo";
    $("#composer-input").focus();
  });
  $("#show-more").addEventListener("click", () => { $("#show-more").textContent = "Đã hiển thị tất cả"; });
  function setPanel(name) {
    $$(".tab").forEach(tab => {
      const active = tab.dataset.panel === name;
      tab.classList.toggle("active", active);
      tab.setAttribute("aria-selected", String(active));
    });
    $("#changes-panel").hidden = name !== "changes";
    $("#browser-panel").hidden = name !== "browser";
    $$(".ext-rail-btn").forEach((button, index) => button.classList.toggle("active", index === (name === "changes" ? 0 : 1)));
    setRight(true);
  }
  $$("[data-panel]").forEach(tab => tab.addEventListener("click", () => setPanel(tab.dataset.panel)));
  $$(".ext-rail-btn").slice(0,2).forEach((button, index) => button.addEventListener("click", () => setPanel(index === 0 ? "changes" : "browser")));
  $("#right-refresh").addEventListener("click", e => {
    const icon = e.currentTarget.querySelector("svg");
    icon.classList.remove("spin-once");
    void icon.offsetWidth;
    icon.classList.add("spin-once");
  });
  const files = {
    "type.css": [
      ["context", "/* Typography-only overrides */"],
      ["deleted", "- --text-main: #ededed;"], ["added", "+ --text-main: #f2f2f2;"],
      ["deleted", "- --body-size: 13.5px;"], ["added", "+ --body-size: 14px;"],
      ["context", "/* Layout unchanged */"],
    ],
    "nav.css": [
      ["context", "/* Navigation text roles */"],
      ["deleted", "- --nav-secondary: #b0b0b0;"], ["added", "+ --nav-secondary: #bcbcbc;"],
      ["deleted", "- --nav-meta: 11px;"], ["added", "+ --nav-meta: 12px;"],
    ],
    "notes.md": [
      ["context", "# Taste Typography Lab"],
      ["added", "+ Demo độc lập, production giữ nguyên."],
    ],
  };
  const escapes = s => s.replace(/[&<>"']/g, ch => ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" })[ch]);
  $$(".file-row").forEach(button => button.addEventListener("click", () => {
    $$(".file-row").forEach(item => item.classList.toggle("selected", item === button));
    $("#diff-name").textContent = button.querySelector(".role-file").textContent;
    $("#diff-view").innerHTML = files[button.dataset.file].map(([kind,line], index) =>
      '<div class="diff-row diff-' + kind + '"><span class="diff-line role-meta">' + String(index+8).padStart(2, "0") +
      '</span><code class="role-code">' + escapes(line) + '</code></div>').join("");
  }));
  $("#diff-copy").addEventListener("click", async () => {
    const text = $$("#diff-view code").map(code => code.textContent).join("\n");
    try { await navigator.clipboard.writeText(text); } catch { /* clipboard unavailable in file URL */ }
  });
  const composer = $("#composer-input");
  function send() {
    const value = composer.value.trim();
    if (!value) { composer.focus(); return; }
    const group = document.createElement("section");
    group.className = "user-group";
    const bubble = document.createElement("div");
    bubble.className = "user-bubble role-body";
    bubble.textContent = value;
    group.appendChild(bubble);
    transcript.querySelector(".transcript-inner").appendChild(group);
    composer.value = "";
    transcript.scrollTop = transcript.scrollHeight;
  }
  $("#send-button").addEventListener("click", send);
  composer.addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); send(); }
  });
  window.addEventListener("keydown", event => {
    if (event.key === "Escape" && !overview.hidden) setOverview(false);
  });
  setMode("taste");
})();
