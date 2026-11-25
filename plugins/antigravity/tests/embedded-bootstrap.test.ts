import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { readFileSync } from "node:fs";

const id = "b".repeat(64);
const flush = async () => {
  for (let i = 0; i < 16; ++i) await new Promise<void>(done => setImmediate(done));
};

class Element {
  tagName: string;
  children: Element[] = [];
  attributes: Record<string, string> = {};
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  className = "";
  textContent = "";
  value = "";
  listeners: Record<string, Function> = {};
  hidden = false;
  parent: Element | null = null;
  classList = {
    add: (value: string) => { this.className += " " + value; },
    remove: (value: string) => {
      this.className = this.className.split(" ").filter(item => item !== value).join(" ");
    },
  };
  constructor(tag = "div") { this.tagName = tag.toUpperCase(); }
  append(...nodes: Element[]) {
    for (const node of nodes) { node.parent = this; this.children.push(node); }
  }
  replaceChildren(...nodes: Element[]) {
    for (const node of this.children) node.parent = null;
    this.children = []; this.append(...nodes);
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter(node => node !== this);
  }
  setAttribute(key: string, value: string) { this.attributes[key] = String(value); }
  addEventListener(type: string, listener: Function) { this.listeners[type] = listener; }
  removeEventListener(type: string, listener: Function) {
    if (this.listeners[type] === listener) delete this.listeners[type];
  }
  showModal() { throw Error("native top-layer dialog escaped Antigravity outlet"); }
  focus() {}
}
function findElement(root: Element, match: (node: Element) => boolean): Element | undefined {
  if (match(root)) return root;
  for (const child of root.children) {
    const found = findElement(child, match);
    if (found) return found;
  }
  return undefined;
}
const hasClass = (node: Element, name: string) => node.className.split(" ").includes(name);

type Indicator = { status: "loading" | "connected"; quota?: { remainingPercent: number }[] } | undefined;
async function mounted(handler: (url: URL, options: RequestInit) => Promise<unknown>) {
  const bundle = await build({
    entryPoints: [resolve(import.meta.dirname, "../src/ui/embedded.public.ts")],
    bundle: true, platform: "browser", format: "iife", target: "es2022",
    write: false, logLevel: "silent",
  });
  const root = new Element();
  const indicators: Indicator[] = [], states: string[] = [], intervals = new Map<number, unknown>();
  let registration: { mount(context: unknown): () => void } | undefined;
  let onAccountDoubleClick: () => void = () => {};
  let onChange: (value: string) => void = () => {};
  let nextTimer = 0;
  runInNewContext(bundle.outputFiles![0].text, {
    window: {
      hostViewRegistry: { register(value: typeof registration) { registration = value; } },
      hhVendorAstryxTabList: {
        mount(_root: unknown, { onAccountDoubleClick: callback, onChange: change }: {
          onAccountDoubleClick: () => void;
          onChange: (value: string) => void;
        }) {
          onAccountDoubleClick = callback;
          onChange = change;
          return {
            setAccountIndicator(value: Indicator) { indicators.push(value); },
            setState(value: string) { states.push(value); },
            dispose() {},
          };
        },
      },
    },
    document: {
      getElementById: () => root,
      createElement: (tag: string) => new Element(tag),
      createElementNS: (_ns: string, tag: string) => new Element(tag),
      addEventListener() {}, removeEventListener() {},
    },
    setInterval(fn: Function, ms: number) {
      const value = ++nextTimer; intervals.set(value, { fn, ms }); return value;
    },
    clearInterval(value: number) { intervals.delete(value); },
    Element, setTimeout, clearTimeout,
    fetch: async (url: URL, options: RequestInit = {}) =>
      Response.json({ value: await handler(new URL(url), options), error: null }),
    URL, AbortController, Intl, Date,
  });
  assert.ok(registration);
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
  const dispose = registration!.mount({ runtimeId: "test", assetBase: "http://localhost/panel/",
    conversations });
  await flush();
  return { root, indicators, states, intervals, onAccountDoubleClick,
    selectTab: (next: string) => onChange(next), dispose };
}

test("Antigravity restores selected account and quota while Navigation is displayed", async () => {
  const calls: string[] = [];
  const view = await mounted(async (url, options) => {
    const route = url.pathname.split("/").at(-1)!;
    calls.push(route);
    if (route === "state") return {
      accounts: [{ id, label: "Saved Google", selected: true, hasCredentials: true }],
      selectedAccountId: id, hasCredentials: true,
    };
    if (route === "quota") {
      assert.equal(JSON.parse(options.body as string).id, id);
      return { plan: "pro", entries: [
        { key: "session", category: "session", name: "5h", remainingPercent: 73, resetAt: null },
        { key: "weekly", category: "weekly", name: "7d", remainingPercent: 41, resetAt: null },
      ], warnings: [] };
    }
    throw Error("Unexpected route " + route);
  });
  try {
    assert.deepEqual(calls, ["state", "quota"]);
    assert.equal(view.states.at(-1), "navigation");
    assert.equal(view.root.children.find(node => node.className === "ag-account-tab")?.hidden, true);
    assert.equal(view.indicators.at(-1)?.status, "connected");
    assert.equal(view.indicators.at(-1)?.quota?.[0]?.remainingPercent, 73);
    assert.equal(view.intervals.size, 2, "login and quota timers live while mounted");
    view.onAccountDoubleClick();
    assert.equal(view.states.at(-1), "accounts");
    assert.equal(calls.length, 2, "opening Accounts reuses the controller");
  } finally {
    view.dispose();
    assert.equal(view.intervals.size, 0);
  }
});

test("Antigravity with no saved account remains in Navigation without OAuth", async () => {
  const calls: string[] = [];
  const view = await mounted(async url => {
    const route = url.pathname.split("/").at(-1)!;
    calls.push(route);
    assert.equal(route, "state");
    return { accounts: [], selectedAccountId: null, hasCredentials: false };
  });
  try {
    assert.deepEqual(calls, ["state"]);
    assert.equal(view.states.at(-1), "navigation");
    assert.equal(view.root.children.find(node => node.className === "ag-account-tab")?.hidden, true);
  } finally { view.dispose(); }
});

test("Antigravity delete confirmation and menus never escape a hidden Accounts outlet", async () => {
  const calls: string[] = [];
  const view = await mounted(async url => {
    const route = url.pathname.split("/").at(-1)!;
    calls.push(route);
    if (route === "state") return {
      accounts: [{ id, label: "Saved Google", selected: true, hasCredentials: true }],
      selectedAccountId: id, hasCredentials: true,
    };
    if (route === "quota") return { plan: "pro", entries: [
      { key: "session", category: "session", name: "5h",
        remainingPercent: 73, resetAt: null },
    ], warnings: [] };
    throw Error("Unexpected route " + route);
  });
  try {
    const accountPanel = findElement(view.root, node => hasClass(node, "ag-account-tab"))!;
    assert.equal(accountPanel.hidden, true);
    assert.equal(calls.join(","), "state,quota", "eager bootstrap still fetches quota");
    view.onAccountDoubleClick();
    assert.equal(accountPanel.hidden, false);
    const remove = findElement(accountPanel, node =>
      node.attributes["aria-label"] === "Xóa tài khoản")!;
    assert.ok(remove);
    remove.listeners.click();
    const overlay = findElement(accountPanel, node => hasClass(node, "ag-confirm-overlay"));
    assert.ok(overlay, "confirmation lives inside the Accounts panel");
    assert.equal(findElement(view.root, node => node.tagName === "DIALOG"), undefined,
      "no document top-layer dialog can escape a hidden tab");
    assert.equal(findElement(overlay!, node => node.attributes.role === "dialog")?.parent,
      overlay);
    let prevented = false;
    overlay!.listeners.keydown({ key: "Escape", preventDefault() { prevented = true; } });
    assert.equal(prevented, true, "Escape is handled within the local confirmation");
    assert.equal(findElement(accountPanel, node => hasClass(node, "ag-confirm-overlay")),
      undefined, "Escape dismisses the confirmation");
    findElement(accountPanel, node =>
      node.attributes["aria-label"] === "Xóa tài khoản")!.listeners.click();
    const cancel = findElement(accountPanel, node => node.textContent === "Hủy xóa")!;
    cancel.listeners.click();
    assert.equal(findElement(accountPanel, node => hasClass(node, "ag-confirm-overlay")),
      undefined, "Cancel dismisses the confirmation");
    findElement(accountPanel, node =>
      node.attributes["aria-label"] === "Xóa tài khoản")!.listeners.click();
    view.selectTab("navigation");
    assert.equal(accountPanel.hidden, true);
    assert.equal(findElement(accountPanel, node => hasClass(node, "ag-confirm-overlay")),
      undefined, "leaving Accounts dismisses pending confirmation");
    const quotaPoll = [...view.intervals.values()].find(item =>
      (item as { ms: number }).ms === 60_000) as { fn: Function; ms: number };
    quotaPoll.fn();
    await flush();
    assert.equal(calls.at(-1), "quota");
    assert.equal(findElement(accountPanel, node => hasClass(node, "ag-confirm-overlay")),
      undefined, "background refresh cannot resurrect confirmation over Navigation");
    view.onAccountDoubleClick();
    assert.equal(accountPanel.hidden, false);
    const headerMenu = findElement(accountPanel, node =>
      node.attributes["aria-label"] === "Tùy chọn Antigravity")!;
    headerMenu.listeners.click();
    assert.ok(findElement(accountPanel, node => hasClass(node, "ag-menu-popup")));
    view.selectTab("navigation");
    assert.equal(findElement(accountPanel, node => hasClass(node, "ag-menu-popup")),
      undefined, "hidden Accounts cannot leave a menu open");
    view.onAccountDoubleClick();
    assert.equal(findElement(accountPanel, node => hasClass(node, "ag-menu-popup")),
      undefined, "returning to Accounts does not resurrect the old menu");
  } finally {
    view.dispose();
    assert.equal(view.intervals.size, 0);
  }
  const css = readFileSync(resolve(import.meta.dirname, "../src/ui/embedded.css"), "utf8");
  assert.doesNotMatch(css, /\.ag-confirm-dialog\s*\{[^}]*position:\s*fixed/s);
  assert.doesNotMatch(css, /\.ag-confirm-dialog::backdrop/);
});
