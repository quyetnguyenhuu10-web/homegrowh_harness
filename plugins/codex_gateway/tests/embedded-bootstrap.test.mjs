import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { runInNewContext } from "node:vm";

const id = "a".repeat(64);
const flush = async () => {
  for (let i = 0; i < 16; ++i) await new Promise(done => setImmediate(done));
};

class Element {
  constructor(tag = "div") {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.attributes = {};
    this.dataset = {};
    this.style = {};
    this.className = "";
    this.listeners = {};
    this.hidden = false;
    this.value = "";
    this.classList = {
      add: value => { this.className += " " + value; },
      remove: value => { this.className = this.className.split(" ").filter(x => x !== value).join(" "); },
    };
  }
  append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
  replaceChildren(...nodes) {
    for (const node of this.children) node.parent = null;
    this.children = []; this.append(...nodes);
  }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(node => node !== this); }
  setAttribute(key, value) { this.attributes[key] = String(value); }
  addEventListener(type, listener) { this.listeners[type] = listener; }
  removeEventListener(type, listener) { if (this.listeners[type] === listener) delete this.listeners[type]; }
  show() { this.shown = true; }
  showModal() { throw Error("Codex confirmation escaped into the Host top layer"); }
  focus() {}
}

async function mounted(handler) {
  const directory = await mkdtemp(join(tmpdir(), "codex-startup-"));
  const output = join(directory, "embedded.js");
  const build = spawnSync("bun", ["build", "src/ui/embedded.public.ts", "--target=browser",
    "--format=iife", `--outfile=${output}`], {
    cwd: resolve(import.meta.dirname, ".."), encoding: "utf8",
  });
  assert.equal(build.status, 0, build.stderr);
  const root = new Element();
  const host = new Element("main"), hostSibling = new Element("aside");
  hostSibling.className = "host-sidebar";
  host.append(hostSibling, root);
  const indicators = [], states = [], documentListeners = [], intervals = new Map();
  let nextTimer = 0, registration, onAccountDoubleClick, onChange;
  runInNewContext(await readFile(output, "utf8"), {
    window: {
      hostViewRegistry: { register(value) { registration = value; } },
      hhVendorAstryxTabList: {
        mount(_root, { onAccountDoubleClick: callback, onChange: change }) {
          onAccountDoubleClick = callback; onChange = change;
          return { setAccountIndicator(value) { indicators.push(value); },
            setState(value) { states.push(value); }, dispose() {} };
        },
      },
      matchMedia() { return { matches: true, addEventListener() {}, removeEventListener() {} }; },
    },
    document: {
      getElementById() { return root; },
      createElement(tag) { return new Element(tag); },
      createElementNS(_ns, tag) { return new Element(tag); },
      addEventListener(type, listener) { documentListeners.push({ type, listener }); },
      removeEventListener(type, listener) {
        const index = documentListeners.findIndex(entry => entry.type === type && entry.listener === listener);
        if (index !== -1) documentListeners.splice(index, 1);
      },
    },
    setTimeout, clearTimeout,
    setInterval(fn, ms) { const value = ++nextTimer; intervals.set(value, { fn, ms }); return value; },
    clearInterval(value) { intervals.delete(value); },
    fetch: async (url, options = {}) => Response.json({
      value: await handler(new URL(url), options), error: null,
    }),
    AbortController, URL, Intl, Date,
  });
  const conversations = {
    initialConversationId: null,
    repositories: async () => [],
    query: async () => [],
    subscribeConversations: () => () => {},
    subscribeRepositories: () => () => {},
    subscribeTitles: () => () => {},
    setPresentation() {},
    ui: { mount() { return { dispose() {} }; } },
  };
  const dispose = registration.mount({ runtimeId: "test", assetBase: "http://localhost/panel/",
    conversations });
  await flush();
  return { root, host, hostSibling, indicators, states, documentListeners, intervals,
    onAccountDoubleClick, onChange, dispose,
    cleanup: () => rm(directory, { recursive: true, force: true }) };
}

test("Codex mounts saved account and quota in Navigation, and stops polling on dispose", async () => {
  const calls = [];
  let running = false;
  const view = await mounted(async (url, options) => {
    const route = url.pathname.split("/").at(-1);
    calls.push(route);
    if (route === "accounts") return {
      accounts: [{ id, label: "Saved Codex", selected: true, hasCredentials: true }],
      selectedAccountId: id, running, verified: running,
    };
    if (route === "action") {
      assert.equal(JSON.parse(options.body).method, "start");
      running = true;
      return { running: true, verified: true };
    }
    if (route === "usage") return { fiveHour: { remainingPercent: 64 },
      weekly: { remainingPercent: 31 }, windows: [] };
    throw Error("Unexpected route " + route);
  });
  try {
    assert.deepEqual(calls, ["accounts", "action", "accounts", "usage"]);
    assert.equal(view.states.at(-1), "navigation");
    assert.equal(view.root.children.find(node => node.className === "cw-account-tab")?.hidden, true);
    assert.equal(view.indicators.at(-1).status, "connected");
    assert.equal(view.indicators.at(-1).quota[0].remainingPercent, 64);
    assert.ok(view.intervals.size, "quota poll exists while mounted");
    view.onAccountDoubleClick();
    assert.equal(view.states.at(-1), "accounts");
    assert.equal(calls.length, 4, "opening Accounts must reuse the existing controller");
  } finally {
    view.dispose();
    assert.equal(view.intervals.size, 0, "quota poll stops on dispose");
    await view.cleanup();
  }
});

test("Codex confirmation stays inside Accounts while eager controller runs under Navigation", async () => {
  const view = await mounted(async url => {
    const route = url.pathname.split("/").at(-1);
    if (route === "accounts") return { accounts: [
      { id, label: "Saved Codex", selected: true, hasCredentials: true },
    ], selectedAccountId: id, running: true, verified: true };
    if (route === "usage") return { fiveHour: { remainingPercent: 64 },
      weekly: { remainingPercent: 31 }, windows: [] };
    throw Error("Unexpected route " + route);
  });
  const descendants = node => [node, ...node.children.flatMap(descendants)];
  const accountsTab = view.root.children.find(node => node.className === "cw-account-tab");
  const content = accountsTab.children.find(node => node.className === "cw-account-dialog__content");
  const css = await readFile(resolve(import.meta.dirname, "../src/ui/embedded.css"), "utf8");
  try {
    assert.equal(accountsTab.hidden, true);
    assert.equal(descendants(view.root).some(node => node.tagName === "DIALOG"), false);
    assert.ok(content.listeners.click, "outside-menu click belongs to this account root");
    assert.equal(view.documentListeners.some(entry => entry.type === "click"), false,
      "Codex does not register a Host-wide click listener");
    view.onAccountDoubleClick();
    assert.equal(accountsTab.hidden, false);
    const removeButton = descendants(accountsTab).find(node => node.attributes["aria-label"] === "Xóa");
    assert.ok(removeButton?.listeners.click);
    removeButton.listeners.click();
    const dialog = descendants(accountsTab).find(node => node.tagName === "DIALOG");
    assert.ok(dialog?.shown, "the confirmation is displayed without native showModal()");
    assert.equal(dialog.attributes["aria-modal"], "false");
    assert.equal(dialog.parent?.className, "cw-confirm-overlay");
    assert.equal(descendants(view.root).filter(node => node.className === "cw-confirm-overlay").length, 1);
    assert.equal(view.host.children.length, 2);
    assert.equal(view.host.children[0], view.hostSibling, "Host sibling is untouched by Codex overlays");
    assert.equal(descendants(view.hostSibling).length, 1, "nothing is portaled into Host sidebar");
    assert.match(css, /\.cw-guide\s*\{[^}]*position:relative/s);
    assert.match(css, /\.cw-confirm-overlay\s*\{[^}]*position:absolute/s);
    assert.doesNotMatch(css, /\.cw-confirm-dialog\s*\{[^}]*position:fixed/s);
    assert.doesNotMatch(css, /\.cw-confirm-dialog::backdrop/);
    let stopped = false;
    dialog.listeners.keydown({ key: "Escape", preventDefault() {},
      stopPropagation() { stopped = true; } });
    assert.equal(stopped, true);
    assert.equal(descendants(accountsTab).some(node => node.tagName === "DIALOG"), false);
    const menuToggle = descendants(accountsTab).find(node => node.attributes["aria-label"] === "Tùy chọn Codex");
    menuToggle.listeners.click();
    assert.ok(descendants(accountsTab).some(node => node.className === "cw-menu-popup"));
    view.onChange("navigation");
    assert.equal(accountsTab.hidden, true, "switching away hides the account surface");
    view.onChange("accounts");
    assert.equal(descendants(accountsTab).some(node => node.className === "cw-menu-popup"), false,
      "menu is dismissed when Accounts is hidden");
    descendants(accountsTab).find(node => node.attributes["aria-label"] === "Xóa").listeners.click();
    assert.ok(descendants(accountsTab).some(node => node.tagName === "DIALOG"));
    view.onChange("navigation");
    view.onChange("accounts");
    assert.equal(descendants(accountsTab).some(node => node.tagName === "DIALOG"), false,
      "confirmation does not reappear when Accounts is reopened");
  } finally {
    view.dispose();
    assert.equal(content.listeners.click, undefined, "the scoped click listener is released on dispose");
    await view.cleanup();
  }
});

test("a late Codex reset response cannot reopen a confirmation after Accounts was hidden", async () => {
  let finishResets, resetReads = 0;
  const pendingResets = new Promise(done => { finishResets = done; });
  const view = await mounted(async url => {
    const route = url.pathname.split("/").at(-1);
    if (route === "accounts") return { accounts: [
      { id, label: "Saved Codex", selected: true, hasCredentials: true },
    ], selectedAccountId: id, running: true, verified: true };
    if (route === "usage") return { fiveHour: { remainingPercent: 64 },
      weekly: { remainingPercent: 31 }, windows: [] };
    if (route === "resets") { resetReads++; return pendingResets; }
    throw Error("Unexpected route " + route);
  });
  const descendants = node => [node, ...node.children.flatMap(descendants)];
  const accountsTab = view.root.children.find(node => node.className === "cw-account-tab");
  try {
    view.onAccountDoubleClick();
    const resetButton = descendants(accountsTab).find(node => node.attributes["aria-label"] === "Lượt đặt lại hạn mức");
    assert.ok(resetButton?.listeners.click);
    resetButton.listeners.click(); await flush();
    assert.equal(resetReads, 1);
    view.onChange("navigation");
    finishResets({ availableCount: 1, requestId: "12345678-1234-4234-8234-123456789012",
      credits: [{ id: "reset-1", title: "One reset", expiresAt: null }] });
    await flush();
    view.onChange("accounts");
    assert.equal(descendants(accountsTab).some(node => node.tagName === "DIALOG"), false);
    assert.equal(descendants(accountsTab).some(node => node.textContent === "Đang đọc lượt đặt lại hạn mức…"), false);
    assert.ok(view.intervals.size, "the quota controller survives tab switching");
  } finally { view.dispose(); await view.cleanup(); }
});

test("Codex without saved credentials stays in Navigation and never starts OAuth", async () => {
  const calls = [];
  const view = await mounted(async url => {
    const route = url.pathname.split("/").at(-1);
    calls.push(route);
    assert.equal(route, "accounts");
    return { accounts: [], selectedAccountId: null, running: false, verified: false };
  });
  try {
    assert.deepEqual(calls, ["accounts"]);
    assert.equal(view.states.at(-1), "navigation");
    assert.equal(view.root.children.find(node => node.className === "cw-account-tab")?.hidden, true);
  } finally { view.dispose(); await view.cleanup(); }
});
