import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

const source = await readFile(new URL('../extension/background.js', import.meta.url), 'utf8');

test('old running backend cannot consume a queued browser prompt before it supports native Send v2', async () => {
  const data = { bridgeToken: 'current-test-token', controlPort: 20133,
    taskStates: {}, bridgeDiagnostics: {} };
  const visited = [];
  const chrome = {
    storage: { local: {
      async get() { return structuredClone(data); },
      async set(value) { Object.assign(data, value); },
    } },
    runtime: { onMessage: { addListener() {} } },
    tabs: { onUpdated: { addListener() {} } },
    alarms: { create() {}, onAlarm: { addListener() {} } },
  };
  const fetch = async (url) => {
    visited.push(new URL(url).pathname);
    return url.endsWith('/v1/next')
      ? { ok: true, json: async () => ({ task: null }) }
      : { ok: false, status: 404, json: async () => ({ error: 'Unknown control endpoint' }) };
  };
  const context = { chrome, fetch, setTimeout, AbortSignal };
  runInNewContext(source + '\nglobalThis.testDispatch = dispatch;', context);
  await context.testDispatch({ id: 'queued-1', sessionId: 'session-one', text: 'Not yet sent' });
  assert.deepEqual(Object.keys(data.taskStates), []);
  assert.deepEqual(visited.filter(path => path === '/v1/fail' || path === '/v1/claim'), []);
  assert.equal(visited.includes('/v1/send-protocol'), true);
  assert.match(data.bridgeDiagnostics['queued-1'].error, /Unknown control endpoint/);
});

test('a lost pre-click recovery ACK retains the new owner and resumes without duplicating Send', async () => {
  const data = { bridgeToken: 'test-token', controlPort: 20133,
    taskStates: {}, bridgeDiagnostics: {} };
  let backendOwner = 'prior-owner';
  const chrome = {
    storage: { local: {
      async get() { return structuredClone(data); },
      async set(value) { Object.assign(data, value); },
    } },
    runtime: { onMessage: { addListener() {} } },
    tabs: { onUpdated: { addListener() {} } },
    alarms: { create() {}, onAlarm: { addListener() {} } },
  };
  const task = { id: 'preclick-recovery', sessionId: 'a-session', text: 'Original prompt' };
  const fetch = async (url, options = {}) => {
    const route = new URL(url).pathname;
    if (route === '/v1/next')
      return { ok: true, json: async () => ({ task: null }) };
    if (route === '/v1/reconcile')
      return { ok: false, status: 409, json: async () => ({ error: 'not dispatched' }) };
    if (route !== '/v1/recover') throw Error('Unexpected control request: ' + route);
    const body = JSON.parse(options.body);
    if (body.owner === 'prior-owner' && body.nextOwner) {
      assert.equal(data.taskStates[task.id].phase, 'recovering',
        'replacement WAL must be persisted before the native owner is changed');
      backendOwner = body.nextOwner;
      // Backend already committed the atomic owner rotation, but Chrome lost
      // the HTTP response. Read-only new-owner recovery must be sufficient.
      throw new TypeError('lost recovery response');
    }
    assert.equal(body.owner, backendOwner);
    assert.equal(body.nextOwner, undefined);
    return { ok: true, json: async () => ({ task }) };
  };
  const context = { chrome, fetch, setTimeout, AbortSignal, crypto: {
    randomUUID: () => 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  } };
  const realm = { ...context, dispatched: 0 };
  runInNewContext(source + '\n' +
    'globalThis.testRecover = recoverSubmitted; dispatch = async () => { globalThis.dispatched++; };',
  realm, { filename: 'background.js' });
  await new Promise(resolve => setTimeout(resolve, 15));
  data.taskStates[task.id] = { phase: 'dispatching', owner: 'prior-owner',
    tabId: 15, sessionId: task.sessionId, nativeBaselineAvailable: true };
  await realm.testRecover();
  assert.equal(realm.dispatched, 1);
  assert.equal(data.taskStates[task.id].phase, 'preparing');
  assert.equal(data.taskStates[task.id].owner, backendOwner);
  assert.equal(data.taskStates[task.id].nextOwner, undefined);
});

test('worker persists a native Send preparation and dispatch fence before permitting the click', async () => {
  let listener;
  const data = { bridgeToken: 'test-key', controlPort: 20133, taskStates: {} };
  let authorizations = 0;
  const chrome = {
    storage: { local: {
      async get() { return structuredClone(data); },
      async set(value) { Object.assign(data, value); },
    } },
    runtime: { onMessage: { addListener(fn) { listener = fn; } } },
    tabs: { onUpdated: { addListener() {} } },
    alarms: { create() {}, onAlarm: { addListener() {} } },
  };
  const fetch = async (url, options) => {
    if (url.endsWith('/v1/next')) return { ok: true, json: async () => ({ task: null }) };
    assert.ok(url.endsWith('/v1/authorize'));
    const body = JSON.parse(options.body);
    assert.equal(body.inputId, 'send-once');
    assert.equal(body.owner, 'one-owner');
    authorizations++;
    return { ok: true, json: async () => ({ authorized: true }) };
  };
  runInNewContext(source, { chrome, fetch, setTimeout, AbortSignal },
    { filename: 'background.js' });
  await new Promise(resolve => setTimeout(resolve, 15));
  data.taskStates['send-once'] = { phase: 'preparing', tabId: 14,
    sessionId: 'session-one', owner: 'one-owner' };
  const sender = { documentId: 'document-1',
    tab: { id: 14, url: 'https://chatgpt.com/c/123' } };
  const send = message => new Promise(resolve => {
    assert.equal(listener({ taskId: 'send-once', ...message }, sender, resolve), true);
  });
  assert.equal((await send({ type: 'bridge-stage', url: sender.tab.url,
    knownIds: ['old'], knownNativeIds: ['native-old'] })).staged, true);
  assert.equal(data.taskStates['send-once'].documentId, 'document-1');
  assert.equal((await send({ type: 'bridge-authorize', url: sender.tab.url })).authorized, true);
  assert.equal(data.taskStates['send-once'].phase, 'dispatching');
  assert.equal(authorizations, 1);
  assert.equal((await send({ type: 'bridge-authorize', url: sender.tab.url })).authorized, false);
  assert.equal(authorizations, 1, 'a stale callback must not dispatch the same Send twice');
});

test('ambiguous native Send recovery only reconciles a page-owned message; never clicks again', async () => {
  let onUpdated;
  const messages = [], receipts = [];
  const data = { bridgeToken: 'test-key', controlPort: 20133, taskStates: {} };
  const chrome = {
    storage: { local: {
      async get() { return structuredClone(data); },
      async set(value) { Object.assign(data, value); },
    } },
    runtime: { onMessage: { addListener() {} } },
    tabs: { onUpdated: { addListener(fn) { onUpdated = fn; } } },
    scripting: { async executeScript(options) {
      if (!options.args) return [{ frameId: 0, result: true }];
      const message = options.args[0];
      messages.push(message);
      if (message.type === 'bridge-reconcile') return [{ frameId: 0, result: {
        submitted: true, messageId: 'user-message-real', conversationId: '2026-chat-b',
        url: 'https://chatgpt.com/c/2026-chat-b', knownNativeIds: ['old'],
        knownIds: ['old'], revision: 0,
      } }];
      if (message.type === 'bridge-watch') return [{ frameId: 0, result: { watching: true } }];
      throw Error('Browser recovery must never re-click Send');
    } },
    alarms: { create() {}, onAlarm: { addListener() {} } },
  };
  const fetch = async (url, options) => {
    if (url.endsWith('/v1/next')) return { ok: true, json: async () => ({ task: null }) };
    if (url.endsWith('/v1/reconcile')) return { ok: true, json: async () => ({
      task: { id: 'unknown-send', text: 'The exact prompt', sessionId: 'session-one' },
    }) };
    if (url.endsWith('/v1/receipt')) {
      receipts.push(JSON.parse(options.body));
      return { ok: true, json: async () => ({ accepted: true }) };
    }
    throw Error('Unexpected control request: ' + url);
  };
  runInNewContext(source, { chrome, fetch, setTimeout, AbortSignal },
    { filename: 'background.js' });
  await new Promise(resolve => setTimeout(resolve, 15));
  data.taskStates['unknown-send'] = {
    phase: 'dispatching', tabId: 14, sessionId: 'session-one',
    owner: 'owner-one', knownIds: ['old'], knownNativeIds: ['old'],
    nativeBaselineAvailable: true,
  };
  onUpdated(14, { url: 'https://chatgpt.com/c/2026-chat-b' },
    { url: 'https://chatgpt.com/c/2026-chat-b' });
  for (let attempt = 0; attempt < 50 && receipts.length === 0; attempt++)
    await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].messageId, 'user-message-real');
  assert.equal(receipts[0].owner, 'owner-one');
  assert.equal(data.taskStates['unknown-send'].phase, 'submitted');
  assert.deepEqual(messages.map(item => item.type), ['bridge-reconcile', 'bridge-watch']);
  assert.equal(messages[0].nativeBaselineAvailable, true);
});

test('session tab reuse refuses a different ChatGPT conversation instead of sending into it', async () => {
  const state = { bridgeToken: 'test-key', controlPort: 20137,
    sessionTabs: { 'owned-session': 12 }, taskStates: {} };
  const creates = [];
  const chrome = {
    storage: { local: {
      async get() { return structuredClone(state); },
      async set(value) { Object.assign(state, value); },
    } },
    runtime: { onMessage: { addListener() {} } },
    tabs: { onUpdated: { addListener() {} }, async get() {
      return { id: 12, url: 'https://chatgpt.com/c/00000000-0000-4000-8000-000000000002' };
    }, async create({ url }) { creates.push(url); return { id: 20, url }; } },
    alarms: { create() {}, onAlarm: { addListener() {} } },
  };
  const context = { chrome, URL, setTimeout, AbortSignal,
    fetch: async () => ({ ok: true, json: async () => ({ task: null }) }) };
  runInNewContext(source + '\n globalThis.testGetTaskTab = getTaskTab;', context);
  const target = { sessionId: 'owned-session', hasAcceptedTurn: true,
    pageUrl: 'https://chatgpt.com/c/00000000-0000-4000-8000-000000000001' };
  const tab = await context.testGetTaskTab(target);
  assert.equal(tab.id, 20);
  assert.deepEqual(creates, [target.pageUrl]);
  assert.equal(state.sessionTabs['owned-session'], 20);
  await assert.rejects(
    context.testGetTaskTab(target, 12), /Prepared browser document navigated away/);
  await assert.rejects(context.testGetTaskTab({ ...target, pageUrl: null }),
    /Cannot recover the confirmed ChatGPT conversation route/);
});

test('Chrome worker automatically discovers default Control API, pairs once for simultaneous calls and never asks user for a token', async () => {
  const state = { taskStates: {} };
  let pairingCalls = 0;
  const paths = [];
  const chrome = {
    storage: { local: {
      async get() { return structuredClone(state); },
      async set(value) { Object.assign(state, value); },
    } },
    runtime: { onMessage: { addListener() {} } },
    tabs: { onUpdated: { addListener() {} } },
    alarms: { create() {}, onAlarm: { addListener() {} } },
  };
  const fetch = async (url, options = {}) => {
    paths.push(url);
    assert.ok(url.startsWith('http://127.0.0.1:20133/'));
    if (url.endsWith('/v1/hello')) return { ok: true, status: 200,
      json: async () => ({ app: 'homegrowh-web-bridge', protocol: 1,
        sendProtocol: 2, autoPair: true }) };
    if (url.endsWith('/v1/pair')) {
      pairingCalls++;
      return { ok: true, status: 200,
        json: async () => ({ ok: true, token: 'z'.repeat(45), protocol: 1 }) };
    }
    assert.equal(options.headers.Authorization, 'Bearer ' + 'z'.repeat(45));
    return { ok: true, status: 200, json: async () => ({ ok: true, task: null }) };
  };
  const context = { chrome, fetch, setTimeout, AbortSignal };
  runInNewContext(source + '\n globalThis.testControl = control;', context);
  await Promise.all([context.testControl('/v1/next'), context.testControl('/v1/health')]);
  assert.equal(pairingCalls, 1);
  assert.equal(state.controlPort, 20133);
  assert.equal(state.bridgeToken, 'z'.repeat(45));
  assert.ok(paths.filter(path => path.endsWith('/v1/next')).length >= 1,
    'startup poll and explicit calls may overlap, but pairing must be unique');
});

test('extension Control API distinguishes transient network loss from a rejected durable snapshot', async () => {
  const chrome = {
    storage: { local: { async get() { return { bridgeToken: 'test-key', controlPort: 20137 }; } } },
    runtime: { onMessage: { addListener() {} } },
    tabs: { onUpdated: { addListener() {} } },
    alarms: { create() {}, onAlarm: { addListener() {} } },
  };
  const context = { chrome, setTimeout, AbortSignal,
    fetch: async () => { throw new TypeError('Failed to fetch'); } };
  runInNewContext(source + '\n globalThis.testControl = control;', context);
  await assert.rejects(context.testControl('/v1/snapshot', { inputId: 'test' }),
    /Homegrowh Control API temporarily unreachable: Failed to fetch/);
});

test('background verifies replayed snapshot with Control instead of inventing an ACK', async () => {
  let listener, verified = 0;
  const data = { bridgeToken: 'test-key', controlPort: 20137, taskStates: {} };
  const chrome = {
    storage: { local: {
      async get() { return structuredClone(data); },
      async set(value) { Object.assign(data, value); },
    } },
    runtime: { onMessage: { addListener(fn) { listener = fn; } } },
    tabs: { onUpdated: { addListener() {} } },
    alarms: { create() {}, onAlarm: { addListener() {} } },
  };
  const fetch = async (url, options) => {
    if (url.endsWith('/v1/next')) return { ok: true, json: async () => ({ task: null }) };
    assert.equal(url, 'http://127.0.0.1:20137/v1/snapshot');
    const payload = JSON.parse(options.body);
    assert.equal(payload.messageId, 'settled-commentary');
    verified++;
    return { ok: true, json: async () => ({
      accepted: true, duplicate: true, sha256: payload.sha256,
    }) };
  };
  runInNewContext(source, { chrome, fetch, setTimeout, AbortSignal },
    { filename: 'background.js' });
  // Let the MV3 startup scan finish while the journal is empty. This test is
  // only about snapshot verification, not a browser tab recovery loop.
  await new Promise(resolve => setTimeout(resolve, 15));
  data.taskStates['same-turn'] = { phase: 'submitted', tabId: 14,
    revision: 2, url: 'https://chatgpt.com/c/existing' };
  const duplicate = await new Promise(resolve => {
    const retained = listener({ type: 'bridge-snapshot', taskId: 'same-turn',
      revision: 1, messageId: 'settled-commentary', text: 'Same immutable text',
      sha256: 'digest', settled: true },
    { tab: { id: 14, url: 'https://chatgpt.com/c/existing' } }, resolve);
    assert.equal(retained, true);
  });
  assert.equal(verified, 1, 'the durable journal must validate the replay');
  assert.equal(duplicate.sha256, 'digest');
  assert.equal(data.taskStates['same-turn'].revision, 2, 'revision remains monotonic');
});

test('ChatGPT SPA navigation reattaches a submitted watcher without clicking Send again', async () => {
  let onUpdated;
  const messages = [];
  const data = { bridgeToken: 'test-key', taskStates: {
    'task-1': { phase: 'submitted', tabId: 14, knownIds: ['message:old'], revision: 0 },
  } };
  const chrome = {
    storage: { local: {
      async get() { return structuredClone(data); },
      async set(value) { Object.assign(data, value); },
    } },
    runtime: { onMessage: { addListener() {} } },
    tabs: { onUpdated: { addListener(fn) { onUpdated = fn; } } },
    scripting: { async executeScript(options) {
      assert.equal(options.world, 'ISOLATED');
      assert.equal(options.target.frameIds[0], 0);
      if (options.args) {
        messages.push({ tabId: options.target.tabId, ...options.args[0] });
        return [{ frameId: 0, result: {
          watching: true, assistantNodes: 1, lastObservedChars: 30,
        } }];
      }
      return [{ frameId: 0, result: true }];
    } },
    alarms: { create() {}, onAlarm: { addListener() {} } },
  };
  runInNewContext(source, { chrome, AbortSignal, setTimeout,
    fetch: async () => ({ ok: true, json: async () => ({ task: null }) }),
  }, { filename: 'background.js' });
  await new Promise(resolve => setTimeout(resolve, 30));
  messages.length = 0;
  onUpdated(14, { url: 'https://chatgpt.com/c/12345678-abcd' },
    { url: 'https://chatgpt.com/c/12345678-abcd' });
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.ok(messages.some(message => message.type === 'bridge-watch' && message.taskId === 'task-1'));
  assert.equal(messages.some(message => message.type === 'bridge-send'), false,
    'recovering an accepted prompt may never submit it again');
  assert.equal(data.bridgeDiagnostics['task-1'].assistantNodes, 1);
});

test('worker verifies final snapshot replay after its local completed phase without reopening the turn', async () => {
  let listener, verified = 0;
  const data = { bridgeToken: 'test-key', taskStates: {} };
  const chrome = {
    storage: { local: {
      async get() { return structuredClone(data); },
      async set(value) { Object.assign(data, value); },
    } },
    runtime: { onMessage: { addListener(fn) { listener = fn; } } },
    tabs: { onUpdated: { addListener() {} } },
    alarms: { create() {}, onAlarm: { addListener() {} } },
  };
  const context = { chrome, setTimeout,
    fetch: async (url, options) => {
      if (url.endsWith('/v1/next')) return { ok: true, json: async () => ({ task: null }) };
      if (url.endsWith('/v1/tool/pending')) return { ok: true, json: async () => null };
      assert.ok(url.endsWith('/v1/snapshot'));
      const message = JSON.parse(options.body);
      verified++;
      return { ok: true, json: async () => ({ accepted: true, duplicate: true,
        completed: true, sha256: message.sha256 }) };
    },
  };
  runInNewContext(source + '\n globalThis.testActive = active;', context);
  await new Promise(resolve => setTimeout(resolve, 10));
  data.taskStates['completed-turn'] = { phase: 'completed', tabId: 14, revision: 2 };
  const send = (tabId, final) => new Promise(resolve => listener({ type: 'bridge-snapshot',
    taskId: 'completed-turn', messageId: 'immutable-final', revision: 3,
    text: 'Saved final', settled: true, final, sha256: 'same-digest' },
  { tab: { id: tabId, url: 'https://chatgpt.com/c/completed' } }, resolve));
  assert.equal((await send(99, true)).error, 'No authorized turn for this browser tab');
  assert.equal(verified, 0, 'another tab cannot replay a completed task');
  assert.equal((await send(14, true)).sha256, 'same-digest');
  assert.equal((await send(14, false)).sha256, 'same-digest');
  assert.equal(verified, 2, 'even a completed replay needs durable validation');
  const chronology = type => new Promise(resolve => listener({ type, taskId: 'completed-turn' },
    { tab: { id: 14, url: 'https://chatgpt.com/c/completed' } }, resolve));
  assert.equal(await chronology('bridge-tool-pending'), null,
    'the polling preflight must allow a final ACK replay to reach snapshot validation');
  assert.match((await chronology('bridge-tool-ack')).error, /No authorized tool chronology/,
    'a completed turn cannot authorize another tool');
  assert.equal(data.taskStates['completed-turn'].phase, 'completed');
  assert.equal(context.testActive.size, 0, 'nonfinal duplicate cannot reopen completed task');
});

test('startup recovery restores the durable receipt before allowing snapshots, without Send', async () => {
  const calls = [];
  const data = { bridgeToken: 'test-key', taskStates: {
    'pending-receipt': { phase: 'submitted', tabId: 14, knownIds: [],
      url: 'https://chatgpt.com/c/receipt', revision: 0 },
  } };
  const chrome = {
    storage: { local: { async get() { return structuredClone(data); }, async set() {} } },
    runtime: { onMessage: { addListener() {} } },
    tabs: { onUpdated: { addListener() {} } },
    scripting: { async executeScript(options) {
      if (options.args) {
        calls.push(options.args[0].type);
        return [{ frameId: 0, result: { watching: true } }];
      }
      return [{ frameId: 0, result: true }];
    } },
    alarms: { create() {}, onAlarm: { addListener() {} } },
  };
  runInNewContext(source, { chrome, setTimeout, fetch: async (url, options) => {
    if (url.endsWith('/v1/receipt')) {
      assert.equal(JSON.parse(options.body).inputId, 'pending-receipt');
      calls.push('receipt');
    }
    return { ok: true, json: async () => ({ task: null, accepted: true }) };
  } });
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.deepEqual(calls, ['receipt', 'bridge-watch']);
});

function bridgeDeliveryHarness({ readyAtStart = false, sendRejects = false,
  obsoleteMessageListener = false, frameError = false } = {}) {
  const deliveries = [];
  const injections = [];
  let installed = readyAtStart;
  const chrome = {
    storage: { local: { async get() { return { bridgeToken: 'test-key', taskStates: {} }; },
      async set() {} } },
    runtime: { onMessage: { addListener() {} } },
    tabs: {
      onUpdated: { addListener() {} },
      async get(tabId) {
        assert.equal(tabId, 14);
        return { id: tabId, url: 'https://chatgpt.com/' };
      },
      async sendMessage() {
        if (obsoleteMessageListener) return undefined;
        throw Error('Runtime messages must not be needed for task dispatch');
      },
    },
    scripting: {
      async executeScript(args) {
        assert.deepEqual(Array.from(args.target.frameIds), [0]);
        if (args.files) {
          injections.push(args);
          if (args.world === 'ISOLATED') installed = true;
          return [{ frameId: 0, result: undefined }];
        }
        const adapter = installed ? {
          version: 3,
          dispatch(message) {
            deliveries.push(message);
            if (sendRejects) throw Error('The tab navigated after the Send click');
            return message.type === 'bridge-watch' ? { watching: true } : { submitted: true };
          },
        } : undefined;
        const scope = { __homegrowhWebBridge: adapter, payload: args.args?.[0] };
        try {
          const result = await runInNewContext(`(${args.func.toString()})(payload)`, scope);
          return [{ frameId: 0, result }];
        } catch (error) {
          if (frameError) return [{ frameId: 0, error: { message: error.message } }];
          throw error;
        }
      },
    },
    alarms: { create() {}, onAlarm: { addListener() {} } },
  };
  const context = { chrome, AbortSignal, setTimeout,
    fetch: async () => ({ ok: true, json: async () => ({ task: null }) }) };
  runInNewContext(source + '\n globalThis.testDelivery = messageToTab;',
    context, { filename: 'background.js' });
  return { send: context.testDelivery, deliveries, injections };
}

test('a tab without a content script is recovered by MAIN and ISOLATED injection before submitting', async () => {
  const browser = bridgeDeliveryHarness();
  const reply = await browser.send(14, { type: 'bridge-send', taskId: '1', text: 'Xin chào' });
  assert.equal(reply.submitted, true);
  assert.deepEqual(browser.injections.map(item => item.world), ['MAIN', 'ISOLATED']);
  assert.deepEqual(Array.from(browser.injections[0].files), ['terminal-main.js']);
  assert.deepEqual(Array.from(browser.injections[1].files),
    ['vendor/chat-on-steroids-dom.js', 'chatgpt-dom.js', 'content.js']);
  assert.equal(browser.deliveries.length, 1);
  assert.equal(browser.deliveries[0].type, 'bridge-send');
});

test('an obsolete runtime listener cannot swallow the result from a direct isolated-world dispatch', async () => {
  const browser = bridgeDeliveryHarness({
    readyAtStart: true, obsoleteMessageListener: true,
  });
  const reply = await browser.send(14, { type: 'bridge-send', taskId: '2', text: 'test' });
  assert.equal(reply.submitted, true);
  assert.equal(browser.deliveries.length, 1);
  assert.equal(browser.injections.length, 0);
});

test('a frame-level execution error is not misreported as a composer rejection', async () => {
  const browser = bridgeDeliveryHarness({
    readyAtStart: true, sendRejects: true, frameError: true,
  });
  await assert.rejects(browser.send(14, { type: 'bridge-send', text: 'Once only' }),
    /ChatGPT adapter execution failed: The tab navigated after the Send click/);
  assert.equal(browser.deliveries.length, 1);
});

test('a one-shot recovery watch can reattach after a full ChatGPT navigation', async () => {
  const browser = bridgeDeliveryHarness();
  await browser.send(14, { type: 'bridge-watch', taskId: 'submitted-1' }, 1);
  assert.deepEqual(browser.injections.map(item => item.world), ['MAIN', 'ISOLATED']);
  assert.equal(browser.deliveries.length, 1);
  assert.equal(browser.deliveries[0].type, 'bridge-watch');
  assert.equal(browser.deliveries.some(item => item.type === 'bridge-send'), false);
});

test('an already healthy watcher is never reinjected when submitting a new turn', async () => {
  const browser = bridgeDeliveryHarness({ readyAtStart: true });
  assert.equal((await browser.send(14, { type: 'bridge-send', text: 'Tiếp theo' })).submitted, true);
  assert.equal(browser.injections.length, 0);
  assert.equal(browser.deliveries.length, 1);
});

test('a lost acknowledgement after Send is never retried on the same tab', async () => {
  const browser = bridgeDeliveryHarness({ sendRejects: true });
  await assert.rejects(browser.send(14, { type: 'bridge-send', text: 'One time only' }),
    /navigated after the Send click/);
  assert.equal(browser.deliveries.length, 1,
    'an uncertain delivery must not click Send again or open another chat');
});
