import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";

const source = await readFile(new URL("../extension/content.js", import.meta.url), "utf8");
const domSource = await readFile(new URL("../extension/chatgpt-dom.js", import.meta.url), "utf8");

function createContentScript(sendMessage) {
  let listener;
  let nextTimer = 0;
  const intervals = new Map();
  const disconnected = [];
  const chrome = { runtime: {
    id: "homegrowh-bridge-test",
    onMessage: { addListener(fn) { listener = fn; } },
    sendMessage,
  } };
  const context = {
    chrome,
    location: { href: "https://chatgpt.com/c/test" },
    document: { body: {}, querySelectorAll() { return []; } },
    MutationObserver: class {
      observe() {}
      disconnect() { disconnected.push(true); }
    },
    setInterval(fn) { const id = ++nextTimer; intervals.set(id, fn); return id; },
    clearInterval(id) { intervals.delete(id); },
    setTimeout,
  };
  runInNewContext(domSource, context, { filename: "chatgpt-dom.js" });
  runInNewContext(source, context, { filename: "content.js" });
  return { chrome, intervals, disconnected, listener,
    get bridge() { return context.__homegrowhWebBridge; } };
}

test("old content script stops heartbeat after synchronous context invalidation", async () => {
  let count = 0;
  const harness = createContentScript(() => {
    count++;
    throw Error("Extension context invalidated.");
  });
  assert.equal(harness.intervals.size, 1);
  const pulse = [...harness.intervals.values()][0];
  assert.doesNotThrow(() => pulse());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(harness.intervals.size, 0);
  assert.equal(count, 1);
  assert.doesNotThrow(() => pulse());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(count, 1, "revoked context must never be messaged again");
});

test("content script readiness probe responds only while its context is live", async () => {
  const harness = createContentScript(async () => { throw Error("Extension context invalidated."); });
  let response;
  harness.listener({ type: "bridge-ready" }, {}, value => { response = value; });
  assert.equal(response.ready, true);
  [...harness.intervals.values()][0]();
  await new Promise(resolve => setImmediate(resolve));
  harness.listener({ type: "bridge-ready" }, {}, value => { response = value; });
  assert.equal(response.ready, false);
});

test("isolated-world adapter provides direct readiness and watch dispatch without runtime listener", () => {
  const harness = createContentScript(async () => ({ ok: true }));
  assert.equal(harness.bridge.version, 3);
  assert.equal(typeof harness.bridge.dispatch, "function");
  const result = harness.bridge.dispatch({
    type: "bridge-watch", taskId: "direct-watch", knownIds: [],
  });
  assert.equal(result.watching, true);
  assert.equal(harness.intervals.size, 2);
  harness.bridge.stop();
  assert.equal(harness.intervals.size, 0);
});

test("invalidating an extension also tears down active DOM observers", async () => {
  const harness = createContentScript(async () => { throw Error("Extension context invalidated."); });
  assert.equal(harness.listener({ type: "bridge-watch", taskId: "smoke", knownIds: [] }, {}, () => {}), false);
  assert.equal(harness.intervals.size, 2);
  const pulse = [...harness.intervals.values()][0];
  pulse();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(harness.intervals.size, 0);
  assert.equal(harness.disconnected.length, 1);
});

test("ordinary service worker send failures do not poison a valid extension context", async () => {
  const harness = createContentScript(async () => { throw Error("Service worker temporarily unavailable"); });
  const pulse = [...harness.intervals.values()][0];
  pulse();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(harness.intervals.size, 1, "transient errors remain recoverable");
});

test("reinjection into one browser document retires predecessor heartbeat and observer", () => {
  let listener;
  let nextTimer = 0;
  const intervals = new Map();
  const disconnected = [];
  const context = {
    chrome: { runtime: {
      id: 'reloaded-hh',
      onMessage: { addListener(fn) { listener = fn; } },
      async sendMessage() { return { ok: true }; },
    } },
    location: { origin: 'https://chatgpt.com', href: 'https://chatgpt.com/c/test' },
    document: { body: {}, querySelectorAll() { return []; } },
    MutationObserver: class { observe() {} disconnect() { disconnected.push(true); } },
    setInterval(fn) { const id = ++nextTimer; intervals.set(id, fn); return id; },
    clearInterval(id) { intervals.delete(id); },
    setTimeout,
  };
  runInNewContext(domSource, context);
  runInNewContext(source, context);
  listener({ type: 'bridge-watch', taskId: 'inflight', knownIds: [] }, {}, () => {});
  assert.equal(intervals.size, 2);
  runInNewContext(source, context);
  assert.equal(intervals.size, 1, 'new worker heartbeat must replace prior worker and watcher');
  assert.equal(disconnected.length, 1);
});

function delegatedCoS({ insertionAccepted = true, sendAccepted = true,
  authorized = true, missingMainWorld = false } = {}) {
  const calls = [];
  const editor = {};
  const native = {
    composer() { return editor; },
    insertPrompt(text, mode, refused) {
      calls.push({ phase: 'insert', text, mode });
      if (!insertionAccepted) { refused('native_edit_rejected'); return false; }
      return true;
    },
    async send(options) {
      calls.push({ phase: 'send', options });
      if (!sendAccepted) { options.explain('send-not-ready'); return false; }
      if (!await options.beforeSend(() => true)) {
        options.explain('not-authorized'); return false;
      }
      const receipt = { id: 'page-owned-user-1', role: 'user' };
      assert.equal(options.acceptUserReceipt(receipt, 'test-conversation'), true);
      assert.equal(options.stillCurrent(), true);
      assert.equal(options.stillCurrentAfterClick(), true);
      return true;
    },
  };
  const context = {
    CLF_DOM: native,
    location: { origin: 'https://chatgpt.com', href: 'https://chatgpt.com/' },
    chrome: { runtime: { id: 'cos-delegated-test', onMessage: { addListener() {} },
      async sendMessage(message) {
        if (message.type === 'bridge-stage') {
          calls.push({ phase: 'stage', message });
          return { staged: true };
        }
        if (message.type === 'bridge-authorize') {
          calls.push({ phase: 'authorize', message });
          return { authorized };
        }
        return { ok: true };
      } } },
    document: { body: {}, querySelectorAll() { return []; } },
    setTimeout, clearTimeout, setInterval() { return 1; }, clearInterval() {},
  };
  if (missingMainWorld) {
    context.window = {
      addEventListener() {}, removeEventListener() {}, postMessage() {},
    };
    context.crypto = { randomUUID: () => '01234567-89ab-4cde-8fab-012345678901' };
    const realTimeout = context.setTimeout;
    // Emulate a MAIN-world reader whose postMessage never produces a reply.
    // Use the real timeout on every other operation so CoS itself is unchanged.
    context.setTimeout = (callback, ms, ...args) =>
      realTimeout(callback, ms === 4000 ? 0 : ms, ...args);
  }
  runInNewContext(domSource, context);
  runInNewContext(source, context);
  return { bridge: context.__homegrowhWebBridge, calls };
}

test('owned bridge delegates text insertion and the entire send/receipt lifecycle to the CoS methods', async () => {
  const harness = delegatedCoS();
  const result = await harness.bridge.dispatch({
    type: 'bridge-send', taskId: 'native-cos-1', text: 'Xin chào qua CoS',
  });
  assert.equal(result.submitted, true);
  assert.deepEqual(harness.calls.map(item => item.phase), ['insert', 'stage', 'send', 'authorize']);
  assert.equal(harness.calls[0].text, 'Xin chào qua CoS');
  assert.equal(harness.calls[0].mode, false);
  assert.equal(harness.calls[2].options.acceptanceTimeoutMs, null);
  assert.equal(harness.calls[2].options.acceptUserReceipt({ role: 'assistant', id: 'x' }, null), false);
});

test('a rejected CoS native insertion never starts a send attempt', async () => {
  const harness = delegatedCoS({ insertionAccepted: false });
  const reply = await harness.bridge.dispatch({ type: 'bridge-send', text: 'Test' });
  assert.equal(reply.submitted, false);
  assert.match(reply.error, /CoS insertPrompt refused: native_edit_rejected/);
  assert.deepEqual(harness.calls.map(item => item.phase), ['insert']);
});

test('a refused CoS send keeps the failure reason and never fabricates a receipt', async () => {
  const harness = delegatedCoS({ sendAccepted: false });
  const reply = await harness.bridge.dispatch({ type: 'bridge-send', text: 'Test' });
  assert.equal(reply.submitted, false);
  assert.match(reply.error, /CoS native send was not accepted: send-not-ready/);
  assert.deepEqual(harness.calls.map(item => item.phase), ['insert', 'stage', 'send']);
});

test('native Send refuses the click when the durable backend dispatch fence declines it', async () => {
  const harness = delegatedCoS({ authorized: false });
  const reply = await harness.bridge.dispatch({ type: 'bridge-send', taskId: 'fenced', text: 'Test' });
  assert.equal(reply.submitted, false);
  assert.match(reply.error, /not-authorized/);
  assert.deepEqual(harness.calls.map(item => item.phase), ['insert', 'stage', 'send', 'authorize']);
});

test('unavailable MAIN-world message probe does not indefinitely block CoS Send', async () => {
  const harness = delegatedCoS({ missingMainWorld: true });
  const result = await harness.bridge.dispatch({
    type: 'bridge-send', taskId: 'reader-unavailable', text: 'Submit with CoS',
  });
  assert.equal(result.submitted, true);
  assert.equal(result.nativeBaselineAvailable, false,
    'unavailable ledger must be recorded as unknown, never fabricated as known');
  assert.equal(result.messageId, 'page-owned-user-1');
  assert.deepEqual(harness.calls.map(item => item.phase),
    ['insert', 'stage', 'send', 'authorize']);
});

test('post-click reconciliation refuses unproven native baselines and never initiates Send', () => {
  const harness = delegatedCoS();
  const native = harness.calls; // The bridge is operating inside the same isolated world.
  // A failed native baseline cannot distinguish a pre-existing identical
  // prompt from the new Send, regardless of any DOM text match.
  const unproven = harness.bridge.dispatch({
    type: 'bridge-reconcile', text: 'Same prompt',
    nativeBaselineAvailable: false, knownNativeIds: [],
  });
  assert.equal(unproven.submitted, false);
  const unavailable = harness.bridge.dispatch({
    type: 'bridge-reconcile', text: 'Same prompt',
    nativeBaselineAvailable: true, knownNativeIds: [],
  });
  assert.equal(unavailable.submitted, false);
  assert.deepEqual(native, [], 'read-only reconciliation must not insert or click');
});
