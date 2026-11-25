import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { runInNewContext } from "node:vm";
import { test } from "node:test";
import { terminalError } from "../src/error.ts";

test("actual renderer uses CSP-allowed HTTP fetch and ACKs only after xterm consumption", async () => {
  const html = readFileSync(new URL("../../../package/chat-workspace/src/ui/index.html", import.meta.url), "utf8");
  const connectSources = /connect-src\s+([^;]+)/.exec(html)?.[1].split(/\s+/);
  assert.ok(connectSources?.includes("http://127.0.0.1:*"), "Current renderer must authorize extension HTTP transport");
  const requests = [], terminals = [];
  let contribution, publishRepository, unregistered = false;
  const listeners = new Map();
  const streams = new Map();
  const push = (stream, frame) => {
    const value = new TextEncoder().encode(JSON.stringify(frame) + "\n");
    if (stream.deliver) { const resolve = stream.deliver; stream.deliver = null; resolve({ done: false, value }); }
    else stream.chunks.push(value);
  };
  class Element {
    hidden = false; children = []; selectors = new Map(); classList = { toggle() {} };
    setAttribute() {} focus() {} remove() { this.removed = true; } append(...children) { this.children.push(...children); }
    getBoundingClientRect() { return { width: 800, height: 400 }; }
    querySelector(selector) {
      if (!this.selectors.has(selector)) this.selectors.set(selector, new Element());
      return this.selectors.get(selector);
    }
  }
  const outlet = new Element();
  class Terminal {
    cols = 80; rows = 24; writes = []; consumed = [];
    constructor() { terminals.push(this); }
    open() {} loadAddon() {} focus() {} clear() {} dispose() { this.disposed = true; } onData() {} onBinary() {}
    write(data, callback) { this.writes.push(data); if (callback) this.consumed.push(callback); }
  }
  class FitAddon { fit() {} }
  class ResizeObserver { observe() {} disconnect() {} }
  const fetch = async (input, options = {}) => {
    const url = new URL(input);
    // This is the existing Host CSP's explicit extension connect-src rule.
    assert.equal(url.protocol, "http:"); assert.equal(url.hostname, "127.0.0.1");
    requests.push({ url, method: options.method ?? "GET", body: options.body });
    const id = url.pathname.match(/(?:stream|message)\/([a-f0-9-]{36})$/)?.[1];
    assert.ok(id);
    const stream = streams.get(id) ?? { chunks: [], deliver: null };
    streams.set(id, stream);
    if (options.method === "POST") {
      const frame = JSON.parse(options.body);
      if (frame.type === "create") push(stream, { type: "ready", cwd: frame.repositoryPath ?? "D:\\repo", pid: 777 });
      if (frame.type === "attach") push(stream, { type: "data", seq: 1, data: "PS> " });
      return { ok: true };
    }
    assert.match(url.pathname, /\/stream\/[a-f0-9-]{36}$/);
    options.signal.addEventListener("abort", () => { if (stream.deliver) { stream.deliver({ done: true }); stream.deliver = null; } });
    return { ok: true, body: { getReader: () => ({
      read: () => stream.chunks.length ? Promise.resolve({ done: false, value: stream.chunks.shift() }) : new Promise(resolve => { stream.deliver = resolve; }),
      releaseLock() {},
    }) } };
  };
  let source = stripTypeScriptTypes(readFileSync(new URL("../src/panel/embedded.public.ts", import.meta.url), "utf8"));
  source = source.replace(/import \{ Terminal \} from "@xterm\/xterm";/, "")
    .replace(/import \{ FitAddon \} from "@xterm\/addon-fit";/, "")
    .replace(/import \{ terminalError \} from "\.\.\/error\.js";/, "");
  let nextId = 0;
  runInNewContext(source, { Terminal, FitAddon, ResizeObserver, terminalError, fetch,
    TextEncoder, TextDecoder, AbortController, URL,
    crypto: { randomUUID: () => `12345678-1234-4234-8234-${String(++nextId).padStart(12, "0")}` },
    document: { getElementById: () => outlet, createElement: () => new Element() },
    window: {
      addEventListener(name, listener) { listeners.set(name, listener); },
      removeEventListener(name, listener) { if (listeners.get(name) === listener) listeners.delete(name); },
      hostViewRegistry: {
        register(value) { contribution = value; },
        registerBuffer(id, receive) {
          assert.equal(id, "terminal");
          publishRepository = receive;
          receive({ conversationId: "conversation-one", repositoryPath: "D:\\repo" });
          return () => { unregistered = true; };
        },
        activateTabs(id) {
          assert.equal(id, "terminal");
          listeners.get("hh:extension-tab-command")?.({ detail: { extensionId: id, tabKey: 1, action: "activate" } });
        },
      },
    },
    requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    WebSocket: function blockedWebSocket() { throw Error("WebSocket is forbidden by the existing renderer CSP"); },
  }, { filename: "terminal-renderer.csp-isolated.js" });
  const dispose = contribution.mount({ runtimeId: "test-outlet", assetBase: "http://127.0.0.1:45678/secret/" });
  try {
    assert.equal(contribution.tabMode, "independent");
    assert.equal(contribution.switchLifecycle, "dispose");
    for (let i = 0; i < 60 && !terminals[0]?.consumed.length; i++) await Promise.resolve();
    assert.equal(terminals[0].consumed.length, 1, "Renderer must consume the streamed prompt");
    const posted = () => requests.filter(request => request.method === "POST").map(request => JSON.parse(request.body));
    assert.deepEqual(posted().map(frame => frame.type), ["create", "attach"]);
    assert.equal(posted()[0].repositoryPath, "D:\\repo");
    terminals[0].consumed.shift()();
    for (let i = 0; i < 40 && posted().length < 3; i++) await Promise.resolve();
    assert.deepEqual(posted().map(frame => frame.type), ["create", "attach", "ack"]);
    assert.equal(posted()[2].seq, 1);
    for (const request of requests.filter(item => item.method === "POST")) assert.match(request.url.pathname, /\/message\/[a-f0-9-]{36}$/);
    // A second Host page gets a fresh shell with the current repository;
    // switching back does not recreate or change the first page's process.
    publishRepository({ conversationId: "conversation-two", repositoryPath: "D:\\next" });
    const hostCommand = (tabKey, action) => listeners.get("hh:extension-tab-command")?.({
      detail: { extensionId: "terminal", tabKey, action },
    });
    hostCommand(2, "activate");
    for (let i = 0; i < 60 && posted().filter(frame => frame.type === "create").length < 2; i++) await Promise.resolve();
    assert.equal(terminals.length, 2);
    assert.deepEqual(posted().filter(frame => frame.type === "create").map(frame => frame.repositoryPath),
      ["D:\\repo", "D:\\next"]);
    assert.equal(outlet.children[0].hidden, true);
    assert.equal(outlet.children[1].hidden, false);
    hostCommand(1, "activate");
    assert.equal(outlet.children[0].hidden, false);
    assert.equal(outlet.children[1].hidden, true);
    assert.equal(terminals.length, 2);
    assert.notEqual(terminals[0].disposed, true);
    hostCommand(2, "close");
    assert.equal(terminals[1].disposed, true);
    assert.notEqual(terminals[0].disposed, true);
    publishRepository(null);
    outlet.children[0].querySelector(".hh-terminal-add").onclick();
    assert.equal(terminals.length, 2, "missing selection must not spawn a shell in stale repo");
    assert.notEqual(terminals[0].disposed, true, "clearing selection must preserve existing shell");
    publishRepository({ conversationId: "conversation-three", repositoryPath: "D:\\third" });
    outlet.children[0].querySelector(".hh-terminal-add").onclick();
    for (let i = 0; i < 60 && posted().filter(frame => frame.type === "create").length < 3; i++) await Promise.resolve();
    assert.equal(terminals.length, 3);
    assert.equal(posted().filter(frame => frame.type === "create")[2].repositoryPath, "D:\\third");
    assert.notEqual(terminals[0].disposed, true);
  } finally { dispose(); }
  assert.equal(unregistered, true);
  assert.equal(terminals[0].disposed, true);
  assert.equal(terminals[2].disposed, true);
});
