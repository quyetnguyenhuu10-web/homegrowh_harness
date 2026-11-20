import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createConversationNavigationUI } from "../src/conversation_canvas.public.ts";

class FakeElement {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.dataset = {};
    this.style = {};
    this.attributes = {};
    this.listeners = {};
    this.className = "";
    this.classList = { add: (...names) => {
      const existing = this.className.split(" ").filter(Boolean);
      this.className = [...new Set([...existing, ...names])].join(" ");
    } };
    this.clientWidth = tag === "div" ? 960 : 0;
    this.clientHeight = tag === "div" ? 650 : 0;
    this.hidden = false;
    this.textContent = "";
    this.value = "";
  }
  append(...children) { this.children.push(...children); for (const child of children) child.parent = this; }
  replaceChildren(...children) { this.children = []; this.append(...children); }
  setAttribute(name, value) { this.attributes[name] = value; }
  getAttribute(name) { return this.attributes[name]; }
  getBoundingClientRect() { return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight }; }
  closest(selector) {
    const classes = selector.split(",").map(item => item.trim().replace(/^\./, ""));
    let current = this;
    while (current) {
      if (classes.some(name => current.className.split(" ").includes(name))) return current;
      current = current.parent;
    }
    return null;
  }
  addEventListener(name, listener) { (this.listeners[name] ??= []).push(listener); }
  dispatch(name, payload = {}) {
    for (const listener of this.listeners[name] ?? []) listener({
      button: 0, pointerId: 1, clientX: 0, clientY: 0, offsetX: 10, offsetY: 10,
      stopPropagation() {}, preventDefault() {}, ...payload,
    });
  }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); }
}
const elements = root => [root, ...root.children.flatMap(elements)];
const button = (root, label) => {
  const target = elements(root).find(node =>
    node.tagName === "BUTTON" && (node.getAttribute("aria-label") === label || node.textContent === label));
  assert.ok(target, `Missing button: ${label}`);
  return target;
};
const flush = async () => { for (let i = 0; i < 8; i++) await new Promise(resolve => setImmediate(resolve)); };

test("both vendor panels can render connected repo/chat nodes, including empty repos", async () => {
  const original = globalThis.document;
  globalThis.document = {
    createElement: tag => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
  };
  try {
    const root = new FakeElement("main");
    let publish, publishRepositories;
    const created = [], opened = [], selected = [];
    let repositoryFetches = 0;
    const api = {
      async repositories() { repositoryFetches++; return [
        { path: "D:/repo-one", name: "repo-one" }, { path: "D:/empty", name: "empty" },
      ]; },
      async query() { return created.length ? [
        { id: "new-a", title: "Hội thoại mới", repositoryPath: "D:/repo-one" },
      ] : []; },
      subscribeRepositories(callback) {
        publishRepositories = callback;
        callback([{ path: "D:/repo-one", name: "repo-one" }, { path: "D:/empty", name: "empty" }]);
        return () => { publishRepositories = undefined; };
      },
      subscribeConversations(callback) {
        publish = callback;
        callback([{ id: "chat-a", title: "Bug fix", repositoryPath: "D:/repo-one" }]);
        return () => { publish = undefined; };
      },
      async create(input) { created.push(input.repositoryPath); return { conversationId: "new-a" }; },
      async open(input) { opened.push(input); },
    };
    const nav = createConversationNavigationUI(root, api, {
      prefix: "cw", label: "Codex", reportError: String, onOpen: id => selected.push(id),
    });
    await nav.show();
    assert.equal(repositoryFetches, 0, "repository subscription replays without refetch/polling");
    const viewport = elements(root).find(node => node.className === "hh-graph__viewport");
    const world = elements(root).find(node => node.className === "hh-graph__world");
    const search = elements(root).find(node => node.getAttribute("aria-label") === "Tìm repo");
    assert.ok(viewport && world && search, "one canvas with its search field");
    assert.equal(root.children[0].children.length, 1, "no separate header/footer containers");
    assert.equal(search.parent, viewport, "search floats directly in the canvas, not a separate bar");
    assert.equal(elements(root).some(node => node.className === "hh-graph__bar"), false,
      "no full-width toolbar stripe");
    assert.equal(elements(root).some(node => node.className.includes("hh-graph__hint")), false);
    assert.equal(elements(root).some(node => node.className.includes("hh-graph__tool")), false);
    const repoNodes = elements(root).filter(node => node.className.includes("hh-graph__node--repo"));
    const chatNodes = elements(root).filter(node => node.className.includes("hh-graph__node--chat"));
    const edges = elements(root).filter(node => node.className.split(" ").includes("hh-graph__edge"));
    assert.equal(repoNodes.length, 2);
    assert.equal(chatNodes.length, 1);
    assert.equal(edges.length, 1);
    const icons = elements(root).filter(node => node.tagName === "SVG" && node.getAttribute("viewBox") === "0 0 24 24");
    assert.equal(icons.length, 3, "inline folder + matching Chat tab SVGs");
    assert.match(elements(icons[0]).find(node => node.tagName === "PATH").getAttribute("d"), /^M3 7a2 /,
      "repo uses folder icon instead of Unicode");
    const chatTabIcon = await readFile(new URL("../src/icons/CalendarChat24Regular.svg", import.meta.url), "utf8");
    const [, tabIconPath] = chatTabIcon.match(/\bd="([^"]+)"/) ?? [];
    assert.ok(tabIconPath);
    assert.equal(elements(icons[1]).find(node => node.tagName === "PATH").getAttribute("d"), tabIconPath,
      "conversation uses the exact CalendarChat24Regular SVG path of the Chat tab");
    assert.match(edges[0].getAttribute("d"), /^M /);
    assert.equal(created.length, 0);
    const initialTransform = world.style.transform;
    let prevented = false;
    viewport.dispatch("wheel", {
      target: viewport, clientX: 200, clientY: 150, deltaY: -120,
      preventDefault() { prevented = true; },
    });
    assert.ok(prevented, "normal wheel zooms canvas without requiring Ctrl");
    assert.notEqual(world.style.transform, initialTransform, "wheel changes scale");
    const zoomTransform = world.style.transform;
    viewport.dispatch("pointerdown", { target: viewport, clientX: 100, clientY: 100 });
    viewport.dispatch("pointermove", { target: viewport, clientX: 150, clientY: 138 });
    viewport.dispatch("pointerup", { target: viewport, clientX: 150, clientY: 138 });
    assert.notEqual(world.style.transform, zoomTransform, "left drag pans the viewport");
    search.value = "empty";
    search.dispatch("input");
    assert.equal(elements(root).filter(node => node.className.includes("hh-graph__node--repo")).length, 1,
      "search filters by repository");
    search.value = "";
    search.dispatch("input");
    publishRepositories([{ path: "D:/repo-one", name: "repo-one" }, { path: "D:/new-repo", name: "new-repo" }]);
    assert.ok(button(root, "Tạo hội thoại trong D:/new-repo"), "newly added repo appears without reopening tab");
    assert.equal(elements(root).filter(node => node.getAttribute("aria-label") === "Tạo hội thoại trong D:/empty").length, 0,
      "removed repo disappears without reopening tab");
    publishRepositories([{ path: "D:/repo-one", name: "repo-one" }, { path: "D:/empty", name: "empty" }]);

    const repo = button(root, "Tạo hội thoại trong D:/repo-one");
    repo.dispatch("pointerdown", { clientX: 5, clientY: 10 });
    repo.dispatch("pointermove", { clientX: 95, clientY: 70 });
    repo.dispatch("pointerup", { clientX: 95, clientY: 70 });
    repo.dispatch("click");
    assert.equal(created.length, 0, "drag cannot accidentally create a conversation");
    assert.match(repo.style.left, /^\d+px$/);
    assert.notEqual(repo.style.left, "48px");

    repo.dispatch("click");
    await flush();
    assert.deepEqual(created, ["D:/repo-one"]);
    assert.equal(opened.length, 0, "repo click creates a node, not an immediate navigation");
    const newNode = button(root, "Mở hội thoại Hội thoại mới");
    assert.notEqual(newNode.disabled, true, "new chat is clickable only after the backend confirms its ID");
    newNode.dispatch("click");
    await flush();
    assert.deepEqual(opened, [{ conversationId: "new-a", target: "extension_panel" }]);
    assert.deepEqual(selected, ["new-a"]);
    assert.equal(root.children[0].hidden, true);

    // Subscription is the authoritative catalog; deleting a chat removes its node.
    await nav.show();
    publish([{ id: "other", title: "Another", repositoryPath: "D:/empty" }]);
    assert.equal(elements(root).filter(node => node.dataset.conversationId === "other").length, 1);
    nav.dispose();
    assert.equal(root.children.length, 0);
    assert.equal(publishRepositories, undefined, "repository listener released on dispose");
  } finally { globalThis.document = original; }
});

test("new node stays disabled until the backend catalog confirms the owner", async () => {
  const original = globalThis.document;
  globalThis.document = {
    createElement: tag => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
  };
  try {
    const root = new FakeElement("main");
    let resolveQuery;
    const opened = [];
    const api = {
      repositories: async () => [{ path: "D:/repo", name: "repo" }],
      query: () => new Promise(resolve => { resolveQuery = resolve; }),
      subscribeRepositories(listener) { listener([{ path: "D:/repo", name: "repo" }]); return () => {}; },
      subscribeConversations(listener) { listener([]); return () => {}; },
      create: async () => ({ conversationId: "created-but-unconfirmed" }),
      open: async input => { opened.push(input.conversationId); },
    };
    const nav = createConversationNavigationUI(root, api, {
      prefix: "cw", label: "Codex", reportError: String, onOpen() {},
    });
    await nav.show();
    button(root, "Tạo hội thoại trong D:/repo").dispatch("click");
    await flush();
    const pending = button(root, "Mở hội thoại Hội thoại mới");
    assert.equal(pending.disabled, true);
    assert.equal(pending.getAttribute("aria-busy"), "true");
    assert.deepEqual(opened, []);
    resolveQuery([]);
    await flush();
    assert.equal(elements(root).some(node => node.dataset.conversationId === "created-but-unconfirmed"), false,
      "ghost owner must not remain clickable after server catalog rejects it");
    assert.match(elements(root).find(node => node.className === "hh-graph__status").textContent,
      /chưa xuất hiện/);
    nav.dispose();
  } finally { globalThis.document = original; }
});

test("unknown owner on open removes stale node after one authoritative reconciliation", async () => {
  const original = globalThis.document;
  globalThis.document = {
    createElement: tag => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
  };
  try {
    const root = new FakeElement("main");
    let queried = 0;
    const api = {
      repositories: async () => [{ path: "D:/repo", name: "repo" }],
      query: async () => { queried++; return []; },
      subscribeRepositories(listener) { listener([{ path: "D:/repo", name: "repo" }]); return () => {}; },
      subscribeConversations(listener) {
        listener([{ id: "stale-owner", title: "Đã bị xóa", repositoryPath: "D:/repo" }]);
        return () => {};
      },
      create: async () => { throw Error("unexpected create"); },
      open: async () => { throw { source: "desktop", operation: "conversation",
        type: "protocol_error", message: "Unknown conversation owner", data: [], causes: [] }; },
    };
    const nav = createConversationNavigationUI(root, api, {
      prefix: "ag", label: "Antigravity", reportError: value => value, onOpen() {},
    });
    await nav.show();
    button(root, "Mở hội thoại Đã bị xóa").dispatch("click");
    await flush();
    assert.equal(queried, 1, "failed owner rechecks one time, with no polling");
    assert.equal(elements(root).some(node => node.dataset.conversationId === "stale-owner"), false);
    assert.match(elements(root).find(node => node.className === "hh-graph__status").textContent,
      /không còn/);
    nav.dispose();
  } finally { globalThis.document = original; }
});
