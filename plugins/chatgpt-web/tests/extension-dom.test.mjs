import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import { webcrypto, createHash } from "node:crypto";

const domSource = await readFile(new URL("../extension/chatgpt-dom.js", import.meta.url), "utf8");
const contentSource = await readFile(new URL("../extension/content.js", import.meta.url), "utf8");
const terminalSource = await readFile(new URL("../extension/terminal-main.js", import.meta.url), "utf8");
const vendoredCosSource = await readFile(new URL(
  "../extension/vendor/chat-on-steroids-dom.js", import.meta.url), "utf8");

test('vendored CoS sender retains upstream routines with a documented no-timeout override', () => {
  assert.equal(createHash('sha256').update(vendoredCosSource).digest('hex'),
    '516d7b05c16cd5b5cef80ba7a553a8707cef6e3b6a2c43af531a4253920c669f');
  const context = { Intl, location: { pathname: '/' }, document: {} };
  runInNewContext(vendoredCosSource, context);
  for (const method of ['composer', 'insertPrompt', 'send', 'sendButton', 'messages'])
    assert.equal(typeof context.CLF_DOM?.[method], 'function', method);
});

function nativeWindow() {
  const handlers = new Set();
  const window = {
    addEventListener(name, callback) { if (name === 'message') handlers.add(callback); },
    removeEventListener(name, callback) { if (name === 'message') handlers.delete(callback); },
    postMessage(data, origin) {
      queueMicrotask(() => {
        for (const handler of [...handlers]) handler({ source: window, origin, data });
      });
    },
  };
  return window;
}

function fakeMessage({ role, messageId, slotKey, searchKey, turnKey, text, progress = false } = {}) {
  const block = { innerText: text, textContent: text, parentElement: null,
    closest(selector) { return progress && selector.includes('[data-interrupted]') ? this : null; } };
  const attrs = {
    ...(role ? { 'data-message-author-role': role } : {}),
    ...(messageId ? { 'data-message-id': messageId } : {}),
    ...(slotKey ? { 'data-content-search-unit-key': slotKey } : {}),
    ...(searchKey ? { 'data-chatgpt-search-unit-key': searchKey } : {}),
    ...(turnKey ? { 'data-turn-key': turnKey } : {}),
  };
  const node = {
    getAttribute(name) { return attrs[name] ?? null; },
    closest() { return null; },
    querySelector(selector) {
      if (selector === '[data-message-id]') return null;
      if (selector === '[data-chatgpt-selection-message-id]') return null;
      if (selector === '[data-chatgpt-search-message-ids]') return null;
      return null;
    },
    querySelectorAll(selector) { return selector.includes('.markdown') ? [block] : []; },
    contains(other) { return other === block; },
  };
  return { node, block };
}

function makeDocument(candidates, editor = null) {
  return { body: {},
    querySelectorAll(selector) {
      if (selector.includes('[data-message-author-role="assistant"]')) return candidates;
      if (selector.includes('#prompt-textarea')) return editor ? [editor] : [];
      return [];
    },
    querySelector() { return null; },
  };
}

function dom(document) {
  const context = { document };
  runInNewContext(domSource, context, { filename: 'chatgpt-dom.js' });
  return context.HH_CHATGPT_DOM;
}

test('classic assistant role keeps authored Unicode and excludes progress content', () => {
  const node = fakeMessage({ role: 'assistant', messageId: 'final-12', text: 'Xin chào ✅\nMã xác nhận' });
  const progress = fakeMessage({ role: 'assistant', messageId: 'progress-12', text: 'Đang suy nghĩ...', progress: true });
  const items = dom(makeDocument([node.node, progress.node])).assistants();
  assert.deepEqual(JSON.parse(JSON.stringify(items)), [{ id: 'message:final-12', text: 'Xin chào ✅\nMã xác nhận' }]);
});

test('new combined shell ignores user slot and collects only assistant slot', () => {
  const answer = fakeMessage({ slotKey: 'thread:turn-4:assistant', text: 'Câu trả lời của AI' });
  const user = fakeMessage({ slotKey: 'thread:turn-4:user', text: 'Nội dung câu hỏi riêng tư' });
  const shell = { getAttribute(name) { return name === 'data-turn-key' ? 'turn-4' : null; },
    closest() { return null; },
    contains(node) { return node === answer.node || node === user.node; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  // The browser's CSS role selector includes the assistant slot but not the user slot.
  const items = dom(makeDocument([shell, answer.node])).assistants();
  assert.equal(items.length, 1);
  assert.equal(items[0].id, 'slot:thread:turn-4:assistant');
  assert.equal(items[0].text, 'Câu trả lời của AI');
  assert.ok(!JSON.stringify(items).includes('Nội dung câu hỏi'));
});

function composerSurface({ labelled = false, disabled = false, voice = false,
  path = 'M12 5 L18 12 L12 19' } = {}) {
  const editor = {
    innerText: 'Tin nhắn đang chờ', textContent: 'Tin nhắn đang chờ',
    isContentEditable: true, isConnected: true,
    matches(selector) { return selector === 'textarea' ? false : false; },
    getClientRects() { return [{}]; },
    getAttribute(name) { return name === 'contenteditable' ? 'true' : null; },
    closest(selector) { return selector === 'form' ? form : null; },
  };
  const button = {
    disabled, isConnected: true, parentElement: null,
    getClientRects() { return [{}]; },
    getAttribute(name) {
      if (name === 'aria-disabled') return this.disabled ? 'true' : null;
      return null;
    },
    hasAttribute(name) { return name === 'data-state' && voice; },
    closest(selector) { return selector === 'form' ? form : null; },
    querySelectorAll(selector) {
      return selector === 'svg path' ? [{ getAttribute() { return path; } }] : [];
    },
  };
  const form = {
    querySelectorAll(selector) {
      if (selector.includes('size-token-button-composer')) return [button];
      if (selector.includes('data-testid="send-button"')) return labelled ? [button] : [];
      return [];
    },
  };
  const document = {
    querySelectorAll(selector) {
      if (selector.includes('#prompt-textarea')) return [editor];
      return [];
    },
  };
  return { editor, button, form, document };
}

function originalCoSDom(document) {
  const context = {
    Intl, document, location: { pathname: '/', origin: 'https://chatgpt.com' },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
  };
  runInNewContext(vendoredCosSource, context);
  return context.CLF_DOM;
}

test('actual CoS unlabeled localized type=button Send resolves in the current composer', () => {
  const surface = composerSurface();
  const adapter = originalCoSDom(surface.document);
  assert.equal(adapter.sendButton(), surface.button);
  surface.editor.innerText = '';
  assert.equal(adapter.sendButton(), null, 'never mistake idle microphone for Send');
});

test('actual CoS detects the disabled native button instead of choosing an alternate', () => {
  const surface = composerSurface({ labelled: true, disabled: true });
  const adapter = originalCoSDom(surface.document);
  assert.equal(adapter.sendButton(), surface.button);
  assert.equal(adapter.sendButton().disabled, true);
  surface.button.disabled = false;
  assert.equal(adapter.sendButton()?.getAttribute('aria-disabled'), null);
});

test('actual CoS rejects voice and stop icons as Send', () => {
  const voice = composerSurface({ voice: true });
  assert.equal(originalCoSDom(voice.document).sendButton(), null);
  const stop = composerSurface({ path: 'M4.5 5.75 stop icon geometry' });
  assert.equal(originalCoSDom(stop.document).sendButton(), null);
});

test('without an assistant anchor, no arbitrary markdown may become an answer', () => {
  assert.equal(dom(makeDocument([])).assistants().length, 0);
});

test('watching a long existing chat does not re-read already known answer bodies', () => {
  const older = Array.from({ length: 80 }, (_, i) =>
    fakeMessage({ role: 'assistant', messageId: `old-${i}`, text: 'History' }));
  const latest = fakeMessage({ role: 'assistant', messageId: 'new-81', text: 'New answer' });
  let olderBodyReads = 0;
  for (const item of older) {
    item.node.querySelectorAll = () => { olderBodyReads++; return [item.block]; };
  }
  const reader = dom(makeDocument([...older.map(x => x.node), latest.node]));
  assert.equal(reader.assistantIds().length, 81);
  const known = new Set(older.map((_, i) => `message:old-${i}`));
  assert.deepEqual(JSON.parse(JSON.stringify(reader.assistants(known))),
    [{ id: 'message:new-81', text: 'New answer' }]);
  assert.equal(olderBodyReads, 0, 'historical markup should not be repeatedly traversed');
});

test('ChatGPT search-unit assistant markup has a stable assistant-only identity', () => {
  const answer = fakeMessage({ searchKey: 'search-9:assistant', text: 'Đã trả lời từ search-unit' });
  assert.deepEqual(JSON.parse(JSON.stringify(dom(makeDocument([answer.node])).assistants())),
    [{ id: 'slot:search-9:assistant', text: 'Đã trả lời từ search-unit' }]);
});

test('rendered Markdown recovers headings, strong emphasis, links and fenced code', () => {
  function txt(value) { return { nodeType: 3, nodeValue: value }; }
  function element(tag, kids = [], attrs = {}) {
    const node = {
      nodeType: 1, tagName: tag.toUpperCase(), childNodes: kids,
      getAttribute(name) { return attrs[name] ?? null; },
      closest() { return null; },
      querySelector(selector) {
        return selector === 'code' ? kids.find(k => k.tagName === 'CODE') ?? null : null;
      },
      get textContent() { return kids.map(k => k.nodeValue ?? k.textContent ?? '').join(''); },
      get children() { return kids.filter(k => k.nodeType === 1); },
    };
    for (const kid of kids) if (kid.nodeType === 1) kid.parentElement = node;
    return node;
  }
  const root = element('div', [
    element('h2', [txt('Tiêu đề')]),
    element('p', [txt('Đây là '), element('strong', [txt('chữ đậm')]), txt(' và '),
      element('a', [txt('nguồn')], { href: 'https://example.com/page' }), txt('.')]),
    element('pre', [element('code', [txt('const a = 1;\n')], { class: 'language-js' })]),
  ]);
  const assistant = fakeMessage({ role: 'assistant', messageId: 'formatted', text: '' });
  assistant.node.querySelectorAll = selector => selector.includes('.markdown') ? [root] : [];
  const items = dom(makeDocument([assistant.node])).assistants();
  assert.equal(items.length, 1);
  assert.equal(items[0].text,
    '## Tiêu đề\n\nĐây là **chữ đậm** và [nguồn](https://example.com/page).\n\n```js\nconst a = 1;\n```');
});

test('terminal controls belong to the exact latest assistant identity', () => {
  const assistant = fakeMessage({ role: 'assistant', messageId: 'terminal', text: 'Đã xong' });
  assistant.node.querySelector = selector => selector.includes('copy-turn-action-button') ? { id: 'copy' } : null;
  const reader = dom(makeDocument([assistant.node]));
  assert.equal(reader.hasTerminalControls('message:terminal'), true);
  assert.equal(reader.hasTerminalControls('message:other'), false);
});

test('completed model answer becomes exactly one final immutable delta segment', async () => {
  let now = 0;
  let listener;
  let timerId = 0;
  const timers = new Map();
  const outputs = [];
  const answer = fakeMessage({ messageId: 'native-final', role: 'assistant', text: 'Chào bạn, kiểm thử DOM đã hoàn tất.' });
  const editor = { isContentEditable: true, innerText: '',
    matches() { return false; }, getAttribute() { return 'plaintext-only'; },
  };
  const document = makeDocument([answer.node], editor);
  const turn = { status: 'complete', items: [
    { type: 'assistant-message', phase: 'final_answer', messageId: 'native-final',
      content: answer.block.textContent, completed: true },
  ] };
  const shell = { __reactFiber$test: { memoizedProps: { entry: { id: 'turn-1', turn } } },
    getAttribute(name) { return name === 'data-turn-key' ? 'turn-1' : null; },
    closest() { return this; }, querySelectorAll() { return []; },
  };
  const originalQuery = document.querySelectorAll.bind(document);
  document.querySelectorAll = selector => selector.includes('[data-app-shell-main-surface]')
    ? [shell] : originalQuery(selector);
  const window = nativeWindow();
  const chrome = { runtime: { id: 'extension-test',
    onMessage: { addListener(fn) { listener = fn; } },
    async sendMessage(value) {
      outputs.push(value);
      if (value.type === 'bridge-snapshot') return { accepted: true, sha256: value.sha256 };
      return { ok: true };
    },
  } };
  const context = {
    chrome, document, window, crypto: webcrypto, TextEncoder, clearTimeout,
    location: { href: 'https://chatgpt.com/c/finished', origin: 'https://chatgpt.com' },
    Date: class extends Date { static now() { return now; } },
    MutationObserver: class { observe() {} disconnect() {} },
    setInterval(fn) { const id = ++timerId; timers.set(id, fn); return id; },
    clearInterval(id) { timers.delete(id); },
    setTimeout,
  };
  runInNewContext(domSource, context, { filename: 'chatgpt-dom.js' });
  runInNewContext(terminalSource, context, { filename: 'terminal-main.js' });
  runInNewContext(contentSource, context, { filename: 'content.js' });
  let status;
  listener({ type: 'bridge-watch', taskId: 'native-turn', knownIds: [] }, {}, value => { status = value; });
  assert.equal(status.assistantNodes, 1);
  // The content script installs its dormant pulse on startup, then the watch.
  const watchTick = [...timers.values()][1];
  await watchTick();
  now = 500;
  await watchTick();
  now = 26_000;
  await watchTick();
  const snapshots = outputs.filter(value => value.type === 'bridge-snapshot');
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].final, true);
  assert.equal(snapshots[0].settled, true);
  assert.equal(snapshots[0].messageId, 'native-final');
  assert.equal(snapshots[0].text, answer.block.textContent);
  assert.equal(timers.size, 1, 'watch timer disposed after final; heartbeat remains');
});

test('interim commentary with idle composer never ends SSE before native MCP/final_answer', async () => {
  let now = 0, listener;
  const outputs = [], intervals = new Map();
  const commentary = fakeMessage({ role: 'assistant', messageId: 'commentary-1',
    text: 'Mình sẽ thử đọc file trong repo trước.' });
  const final = fakeMessage({ role: 'assistant', messageId: 'final-2',
    text: 'Đã đọc file qua MCP và đây là nội dung.' });
  let shown = commentary.node;
  const editor = { isContentEditable: true, innerText: '', matches() { return false; },
    getAttribute() { return 'plaintext-only'; } };
  const shellTurn = { status: 'in_progress', items: [
    { type: 'assistant-message', phase: 'commentary', messageId: 'commentary-1',
      content: commentary.block.textContent, completed: true },
  ] };
  const shell = { __reactFiber$test: { memoizedProps: { entry: { id: 'turn-1', turn: shellTurn } } },
    getAttribute(name) { return name === 'data-turn-key' ? 'turn-1' : null; },
    closest() { return this; }, querySelectorAll() { return []; },
  };
  const doc = makeDocument([], editor);
  const oldQuery = doc.querySelectorAll.bind(doc);
  doc.querySelectorAll = selector => selector.includes('[data-app-shell-main-surface]') ? [shell] :
    selector.includes('[data-message-author-role="assistant"]') ? [shown] : oldQuery(selector);
  const window = nativeWindow();
  const context = {
    document: doc, window, location: { origin: 'https://chatgpt.com', href: 'https://chatgpt.com/c/test' },
    crypto: webcrypto, TextEncoder, setTimeout, clearTimeout,
    Date: class extends Date { static now() { return now; } },
    MutationObserver: class { observe() {} disconnect() {} },
    setInterval(fn) { const id = intervals.size + 1; intervals.set(id, fn); return id; },
    clearInterval(id) { intervals.delete(id); },
    chrome: { runtime: { id: 'hh', onMessage: { addListener(fn) { listener = fn; } },
      async sendMessage(msg) {
        outputs.push(msg);
        return { accepted: true, sha256: msg.sha256 };
      },
    } },
  };
  runInNewContext(domSource, context);
  runInNewContext(terminalSource, context);
  runInNewContext(contentSource, context);
  listener({ type: 'bridge-watch', taskId: 'read-file', knownIds: [] }, {}, () => {});
  const tick = [...intervals.values()][1];
  await tick();
  now = 2_000;
  await tick();
  now = 28_000; // Previously the 25-second heuristic closed the turn here.
  await tick();
  assert.equal(outputs.filter(msg => msg.type === 'bridge-snapshot' && msg.final).length, 0);
  const intermediate = outputs.filter(msg => msg.type === 'bridge-snapshot');
  assert.equal(intermediate.length, 1);
  assert.equal(intermediate[0].final, false);
  assert.equal(intermediate[0].settled, true);
  assert.equal(intermediate[0].text, commentary.block.textContent);
  assert.equal(intervals.size, 2, 'the browser must keep watching during tool activity');

  // A native MCP tool round is allowed to finish without finishing ChatGPT's
  // turn. Later the assistant emits the actual final message.
  shown = final.node;
  shellTurn.items.push({ type: 'assistant-message', phase: 'final_answer',
    messageId: 'final-2', content: final.block.textContent, completed: true });
  shellTurn.status = 'complete';
  now = 30_000;
  await tick();
  now = 31_500;
  await tick();
  const snapshots = outputs.filter(msg => msg.type === 'bridge-snapshot');
  assert.equal(snapshots.at(-1).final, true);
  assert.ok(snapshots.at(-1).text.includes('Đã đọc file qua MCP'));
  assert.equal(snapshots.length, 2, 'each finished message is sent once, not each DOM mutation');
  assert.equal(intervals.size, 1);
});

test('old completed turn cannot authorize the new message as final', async () => {
  const staleTurn = { status: 'complete', items: [
    { type: 'assistant-message', phase: 'final_answer', messageId: 'prior-final', completed: true },
  ] };
  const latestTurn = { status: 'in_progress', items: [
    { type: 'assistant-message', phase: 'commentary', messageId: 'working', completed: true },
  ] };
  const makeShell = (key, turn) => ({
    __reactFiber$test: { memoizedProps: { entry: { id: key, turn } } },
    getAttribute(name) { return name === 'data-turn-key' ? key : null; },
    closest() { return this; }, querySelectorAll() { return []; },
  });
  const oldShell = makeShell('old-turn', staleTurn);
  const newShell = makeShell('new-turn', latestTurn);
  const window = nativeWindow();
  const location = { origin: 'https://chatgpt.com' };
  const context = { window, location, document: {
    querySelectorAll() { return [oldShell, newShell]; },
  } };
  runInNewContext(terminalSource, context);
  const request = observedId => new Promise(resolve => {
    const id = webcrypto.randomUUID();
    const receive = event => {
      if (event.data.type !== 'homegrowh-native-terminal-result-v1' || event.data.requestId !== id) return;
      window.removeEventListener('message', receive);
      resolve(event.data);
    };
    window.addEventListener('message', receive);
    window.postMessage({ type: 'homegrowh-native-terminal-request-v1', requestId: id, observedId }, location.origin);
  });
  const interim = await request('message:working');
  assert.equal(interim.terminal, false);
  assert.equal(interim.available, true);
  assert.equal(interim.completed, true, 'finished commentary is eligible for a nonterminal delta');
  const former = await request('message:prior-final');
  assert.equal(former.terminal, true, 'old turn still has its own final, not the new turn');
});

test('missing native baseline on existing chat never publishes or terminates on an old native final', async () => {
  let now = 0, listener, nextTimer = 0;
  const timers = new Map(), outputs = [];
  const old = fakeMessage({ role: 'assistant', messageId: 'old', text: 'Previous answer' });
  const turn = { status: 'complete', items: [], messages: [
    { id: 'old', author: { role: 'assistant' }, channel: 'final',
      content: { content_type: 'text', parts: [old.block.textContent] },
      status: 'finished_successfully', end_turn: true },
  ] };
  const shell = {
    __reactFiber$test: { memoizedProps: { entry: { id: 'old-turn', turn } } },
    getAttribute(name) { return name === 'data-turn-key' ? 'old-turn' : null; },
    closest() { return this; }, querySelectorAll() { return []; },
  };
  const document = makeDocument([old.node]);
  const originalQuery = document.querySelectorAll.bind(document);
  document.querySelectorAll = selector => selector.includes('[data-app-shell-main-surface]')
    ? [shell] : originalQuery(selector);
  const window = nativeWindow(), origin = 'https://chatgpt.com';
  const context = {
    document, window, crypto: webcrypto, TextEncoder,
    location: { origin, href: `${origin}/c/existing` },
    Date: class extends Date { static now() { return now; } },
    MutationObserver: class { observe() {} disconnect() {} },
    setInterval(fn) { const id = ++nextTimer; timers.set(id, fn); return id; },
    clearInterval(id) { timers.delete(id); },
    setTimeout, clearTimeout,
    chrome: { runtime: {
      id: 'extension-missing-baseline-test', onMessage: { addListener(fn) { listener = fn; } },
      async sendMessage(value) {
        outputs.push(value);
        return { accepted: true, sha256: value.sha256 };
      },
    } },
  };
  runInNewContext(domSource, context);
  runInNewContext(terminalSource, context);
  runInNewContext(contentSource, context);

  // Establish that the stale native final is present and would be terminal
  // if accidentally treated as the reply to the newly watched request.
  const requestId = webcrypto.randomUUID();
  const nativeLedger = new Promise(resolve => {
    const receive = event => {
      if (event.data?.type !== 'homegrowh-native-public-messages-result-v1' ||
          event.data.requestId !== requestId) return;
      window.removeEventListener('message', receive);
      resolve(event.data);
    };
    window.addEventListener('message', receive);
  });
  window.postMessage({ type: 'homegrowh-native-public-messages-request-v1', requestId }, origin);
  const stale = await nativeLedger;
  assert.equal(stale.available, true);
  assert.deepEqual(JSON.parse(JSON.stringify(stale.messages)),
    [{ id: 'old', text: 'Previous answer', completed: true, terminal: true }]);

  let state;
  listener({ type: 'bridge-watch', taskId: 'new-request',
    knownIds: ['message:old'], knownNativeIds: [], nativeBaselineAvailable: false },
  {}, value => { state = value; });
  assert.equal(state.watching, true);
  assert.equal(state.assistantNodes, 0, 'known DOM history must remain excluded');
  const tick = [...timers.values()][1];
  for (const timestamp of [0, 1_000, 26_000]) {
    now = timestamp;
    await tick();
  }
  assert.deepEqual(outputs.filter(value => value.type === 'bridge-snapshot'), [],
    'old native end_turn must never become a fresh message');
  assert.deepEqual(outputs.filter(value => value.type === 'bridge-error'), []);
  assert.equal(timers.size, 2, 'watch stays active; only heartbeat and watch timers exist');
  listener({ type: 'bridge-inspect', taskId: 'new-request' }, {}, value => { state = value; });
  assert.equal(state.watching, true, 'stale native final must not close the watcher');
  assert.equal(state.observedMessages, 0);
});

test('watcher rejects completed previous-turn prose even if its message IDs appear after Send', async () => {
  // Real regression: the owned journal had accepted three NSIS messages
  // before the newly requested tool-result work, all under ONE Harness input.
  const old = { status: 'complete', items: [], messages: [
    { id: 'late-nsis-1', author: { role: 'assistant' }, channel: 'commentary',
      content: { content_type: 'text', parts: ['NSIS old answer'] },
      status: 'finished_successfully', end_turn: false },
  ] };
  const newer = { status: 'complete', items: [], messages: [
    { id: 'right-answer', author: { role: 'assistant' }, channel: 'final',
      content: { content_type: 'text', parts: ['Tool result should be tagged text'] },
      status: 'finished_successfully', end_turn: true },
  ] };
  const shell = (key, turn) => ({
    __reactFiber$test: { memoizedProps: { entry: { id: key, turn } } },
    getAttribute(name) { return name === 'data-turn-key' ? key : null; },
    closest() { return this; }, querySelectorAll() { return []; },
  });
  let shown = shell('old-turn', old), listener, timer = 0;
  const intervals = new Map(), emitted = [];
  const origin = 'https://chatgpt.com';
  const context = {
    window: nativeWindow(), crypto: webcrypto, TextEncoder,
    location: { origin, href: origin + '/c/11111111-2222-3333-4444-555555555555' },
    document: { body: {}, querySelectorAll(selector) {
      return selector.includes('[data-app-shell-main-surface]') ? [shown] : [];
    } },
    MutationObserver: class { observe() {} disconnect() {} },
    setInterval(fn) { intervals.set(++timer, fn); return timer; },
    clearInterval(id) { intervals.delete(id); }, setTimeout, clearTimeout,
    chrome: { runtime: {
      id: 'owned-turn-fence', onMessage: { addListener(fn) { listener = fn; } },
      async sendMessage(message) {
        emitted.push(message);
        if (message.type === 'bridge-tool-pending') return {};
        return { accepted: true, sha256: message.sha256 };
      },
    } },
  };
  runInNewContext(domSource, context);
  runInNewContext(terminalSource, context);
  runInNewContext(contentSource, context);
  listener({ type: 'bridge-watch', taskId: 'new-user-request',
    knownIds: [], knownNativeIds: [], nativeBaselineAvailable: true,
    baselineTurnKey: 'old-turn', expectedTurnKey: 'new-turn' }, {}, () => {});
  const tick = [...intervals.values()][1];
  await tick();
  assert.equal(emitted.filter(e => e.type === 'bridge-snapshot').length, 0,
    'old NSIS completion must never be journaled to the new user request');
  shown = shell('other-chat', old);
  await tick();
  assert.equal(emitted.filter(e => e.type === 'bridge-snapshot').length, 0,
    'a new but unrelated turn key is also forbidden');
  shown = shell('new-turn', newer);
  await tick();
  const snapshots = emitted.filter(e => e.type === 'bridge-snapshot');
  assert.deepEqual(snapshots.map(e => e.text), ['Tool result should be tagged text']);
  assert.equal(snapshots[0].final, true);
});

test('native terminal reader rejects a stale React Fiber alternate after a tool-phase rerender', async () => {
  const previous = { status: 'complete', items: [
    { type: 'assistant-message', phase: 'final_answer', messageId: 'final-x', completed: true },
  ] };
  const current = { status: 'in_progress', items: [
    { type: 'assistant-message', phase: 'final_answer', messageId: 'final-x', completed: false },
  ] };
  const rootState = {};
  const oldRoot = { tag: 3, stateNode: rootState, child: null };
  const freshRoot = { tag: 3, stateNode: rootState, child: null };
  oldRoot.alternate = freshRoot;
  freshRoot.alternate = oldRoot;
  rootState.current = freshRoot;
  const oldFiber = { memoizedProps: { entry: { id: 'turn-x', turn: previous } }, return: oldRoot };
  const freshFiber = { memoizedProps: { entry: { id: 'turn-x', turn: current } }, return: freshRoot };
  oldFiber.alternate = freshFiber;
  freshFiber.alternate = oldFiber;
  oldRoot.child = oldFiber;
  freshRoot.child = freshFiber;
  const node = { __reactFiber$test: oldFiber,
    getAttribute(name) { return name === 'data-turn-key' ? 'turn-x' : null; },
    closest() { return this; }, querySelectorAll() { return []; } };
  const window = nativeWindow(), origin = 'https://chatgpt.com';
  runInNewContext(terminalSource, { window, location: { origin }, document: {
    querySelectorAll() { return [node]; },
  } });
  const inspect = async () => {
    const id = webcrypto.randomUUID();
    return new Promise(resolve => {
      const listener = event => {
        if (event.data?.type !== 'homegrowh-native-terminal-result-v1' || event.data.requestId !== id) return;
        window.removeEventListener('message', listener);
        resolve(event.data);
      };
      window.addEventListener('message', listener);
      window.postMessage({ type: 'homegrowh-native-terminal-request-v1',
        requestId: id, observedId: 'message:final-x' }, origin);
    });
  };
  assert.equal((await inspect()).terminal, false, 'must read committed in-progress tree, not the stale completed alternate');
  current.status = 'complete';
  current.items[0].completed = true;
  assert.equal((await inspect()).terminal, true, 'native completion on committed tree is authoritative');
});

test('multiple interleaved assistant messages commit in DOM order only after their own native completion', async () => {
  let now = 0;
  let listener;
  let nextTimer = 0;
  const timers = new Map();
  const outputs = [];
  const first = fakeMessage({ role: 'assistant', messageId: 'step-1', text: 'Mở README.md ✅' });
  const second = fakeMessage({ role: 'assistant', messageId: 'step-2', text: 'Đọc xong phần giới thiệu.' });
  // The rendered text intentionally loses syntax and link destinations. The
  // native typed ledger is authoritative for the authored Markdown.
  const final = fakeMessage({ role: 'assistant', messageId: 'answer-3',
    text: 'Kết quả 🧪\nXem chi tiết tại nguồn\nconst x = `OK`;' });
  const expectedFinal = '## Kết quả 🧪\n\nXem **chi tiết** tại [nguồn](https://example.com/r)\n\n```js\nconst x = `OK`;\n```';

  const assistant = (id, channel, text, status, endTurn = false) => ({
    id, author: { role: 'assistant' }, channel,
    content: { content_type: 'text', parts: [text] }, status, end_turn: endTurn,
  });
  // Exercise the modern typed message ledger, including a non-public analysis
  // entry interleaved between two public assistant messages.
  const turn = { status: 'in_progress', items: [], messages: [
    assistant('step-1', 'commentary', first.block.textContent, 'finished_successfully'),
    assistant('internal-analysis', 'analysis', 'PRIVATE TOOL THOUGHT', 'finished_successfully'),
    assistant('step-2', 'commentary', second.block.textContent, 'in_progress'),
    assistant('answer-3', 'final', expectedFinal, 'in_progress'),
  ] };
  const shell = {
    __reactFiber$test: { memoizedProps: { entry: { id: 'turn-ordered', turn } } },
    getAttribute(name) { return name === 'data-turn-key' ? 'turn-ordered' : null; },
    closest() { return this; }, querySelectorAll() { return []; },
  };
  const document = makeDocument([first.node, second.node, final.node]);
  const oldQuery = document.querySelectorAll.bind(document);
  document.querySelectorAll = selector => selector.includes('[data-app-shell-main-surface]')
    ? [shell] : oldQuery(selector);
  const context = {
    document, window: nativeWindow(), crypto: webcrypto, TextEncoder,
    location: { origin: 'https://chatgpt.com', href: 'https://chatgpt.com/c/order' },
    Date: class extends Date { static now() { return now; } },
    MutationObserver: class { observe() {} disconnect() {} },
    setInterval(fn) { const id = ++nextTimer; timers.set(id, fn); return id; },
    clearInterval(id) { timers.delete(id); },
    setTimeout, clearTimeout,
    chrome: { runtime: {
      id: 'extension-order-test', onMessage: { addListener(fn) { listener = fn; } },
      async sendMessage(value) {
        outputs.push(value);
        return { accepted: true, sha256: value.sha256 };
      },
    } },
  };
  runInNewContext(domSource, context);
  runInNewContext(terminalSource, context);
  runInNewContext(contentSource, context);
  listener({ type: 'bridge-watch', taskId: 'ordered', knownIds: [] }, {}, () => {});
  const tick = [...timers.values()][1];
  const snapshots = () => outputs.filter(value => value.type === 'bridge-snapshot');

  await tick();
  now = 1_000;
  await tick();
  assert.deepEqual(snapshots().map(value => value.messageId), ['step-1'],
    'later visible answers cannot leapfrog an unfinished intermediate message');
  assert.equal(snapshots()[0].final, false);

  turn.messages[2].status = 'finished_successfully';
  now = 2_000;
  await tick();
  assert.deepEqual(snapshots().map(value => value.messageId), ['step-1', 'step-2']);
  turn.status = 'complete'; // Stop/copy/turn status alone does not prove final completion.
  now = 20_000;
  await tick();
  assert.equal(snapshots().length, 2);
  assert.equal(timers.size, 2, 'the watch must survive incomplete final_answer');

  turn.messages[3].status = 'finished_successfully';
  turn.messages[3].end_turn = true;
  now = 21_000;
  await tick();
  assert.deepEqual(snapshots().map(value => value.messageId),
    ['step-1', 'step-2', 'answer-3']);
  assert.deepEqual(snapshots().map(value => value.text),
    ['Mở README.md ✅', 'Đọc xong phần giới thiệu.', expectedFinal]);
  assert.deepEqual(snapshots().map(value => value.final), [false, false, true]);
  assert.ok(snapshots().every(value => value.settled === true && /^[a-f0-9]{64}$/.test(value.sha256)));
  assert.equal(timers.size, 1, 'only the terminal message closes the watcher');
});

test('CoS source-order: a later MCP call seals preceding in-progress commentary, without ending the turn', async () => {
  const turn = { status: 'in_progress', items: [
    { type: 'chatgpt-reasoning-group', items: [
      { type: 'assistant-message', phase: 'commentary', messageId: 'before-1',
        content: 'Đang đọc file đầu tiên', completed: false },
      { type: 'mcp-tool-call', callId: 'call-1', invocation: {
        server: 'Homegrowh', tool: 'hh_read' }, completed: false },
      { type: 'assistant-message', phase: 'commentary', messageId: 'between',
        content: 'Tiếp tục kiểm tra file thứ hai', completed: false },
      { type: 'mcp-tool-call', callId: 'call-2', invocation: {
        server: 'Homegrowh', tool: 'hh_read' }, completed: true },
      { type: 'assistant-message', phase: 'commentary', messageId: 'still-writing',
        content: 'Tôi sẽ tổng hợp', completed: false },
    ] },
    { type: 'assistant-message', phase: 'final_answer', messageId: 'final',
      content: 'Kết luận', completed: false },
  ] };
  const shell = {
    __reactFiber$test: { memoizedProps: { entry: { id: 'order-turn', turn } } },
    getAttribute(name) { return name === 'data-turn-key' ? 'order-turn' : null; },
    closest() { return this; }, querySelectorAll() { return []; },
  };
  const window = nativeWindow();
  const context = {
    document: { querySelectorAll() { return [shell]; } }, window,
    location: { origin: 'https://chatgpt.com' },
  };
  runInNewContext(terminalSource, context);
  async function readLedger() {
    const requestId = webcrypto.randomUUID();
    return new Promise(resolve => {
      const received = event => {
        if (event.data?.requestId !== requestId ||
            event.data.type !== 'homegrowh-native-public-messages-result-v1') return;
        window.removeEventListener('message', received);
        resolve(event.data);
      };
      window.addEventListener('message', received);
      window.postMessage({ type: 'homegrowh-native-public-messages-request-v1',
        requestId }, context.location.origin);
    });
  }
  const ledger = await readLedger();
  assert.deepEqual(JSON.parse(JSON.stringify(ledger.messages)), [
    { id: 'before-1', text: 'Đang đọc file đầu tiên', completed: true, terminal: false },
    { id: 'between', text: 'Tiếp tục kiểm tra file thứ hai', completed: true, terminal: false },
    { id: 'still-writing', text: 'Tôi sẽ tổng hợp', completed: false, terminal: false },
    { id: 'final', text: 'Kết luận', completed: false, terminal: false },
  ], 'tool successors release only the authored text preceding them');
  assert.equal(ledger.terminal, false);
  turn.items[0].items[4].completed = true;
  turn.status = 'complete'; // No fabricated final from page status alone.
  assert.equal((await readLedger()).messages.at(-1).terminal, false);
  turn.items[1].completed = true;
  assert.equal((await readLedger()).terminal, true);
});

test('CoS flat chronology: tool invocation seals earlier commentary, not the post-tool draft', async () => {
  const turn = { status: 'in_progress', messages: [
    { id: 'old-work', author: { role: 'assistant' }, channel: 'commentary',
      status: 'in_progress', content: { content_type: 'text', parts: ['Bắt đầu tìm kiếm'] } },
    { id: 'call', author: { role: 'assistant' }, recipient: 'api_tool.call_tool',
      status: 'finished_successfully', content: { content_type: 'text', parts: ['hidden tool arguments'] } },
    { id: 'tool-result', author: { role: 'tool', name: 'api_tool.call_tool' },
      content: { content_type: 'text', parts: ['private tool result'] } },
    { id: 'next-work', author: { role: 'assistant' }, channel: 'commentary',
      status: 'in_progress', content: { content_type: 'text', parts: ['Đang đọc kết quả'] } },
  ] };
  const shell = {
    __reactFiber$test: { memoizedProps: { entry: { id: 'flat-turn', turn } } },
    getAttribute(name) { return name === 'data-turn-key' ? 'flat-turn' : null; },
    closest() { return this; }, querySelectorAll() { return []; },
  };
  const window = nativeWindow();
  const context = { window, location: { origin: 'https://chatgpt.com' },
    document: { querySelectorAll() { return [shell]; } } };
  runInNewContext(terminalSource, context);
  const requestId = webcrypto.randomUUID();
  const response = new Promise(resolve => {
    window.addEventListener('message', event => {
      if (event.data?.requestId === requestId &&
          event.data.type === 'homegrowh-native-public-messages-result-v1') resolve(event.data);
    });
  });
  window.postMessage({ type: 'homegrowh-native-public-messages-request-v1', requestId },
    context.location.origin);
  const ledger = await response;
  assert.deepEqual(JSON.parse(JSON.stringify(ledger.messages)), [
    { id: 'old-work', text: 'Bắt đầu tìm kiếm', completed: true, terminal: false },
    { id: 'next-work', text: 'Đang đọc kết quả', completed: false, terminal: false },
  ]);
});

test('watcher durably commits preceding commentary before acknowledging the MCP tool-order barrier', async () => {
  const turn = { status: 'in_progress', items: [{
    type: 'chatgpt-reasoning-group', items: [
      { type: 'assistant-message', messageId: 'before-tool',
        phase: 'commentary', completed: false, content: 'Đầu tiên đọc repo' },
      { type: 'mcp-tool-call', callId: 'first-call',
        invocation: { server: 'Homegrowh', tool: 'hh_read' }, completed: false },
    ],
  }] };
  const shell = {
    __reactFiber$test: { memoizedProps: { entry: { id: 'active-turn', turn } } },
    getAttribute(name) { return name === 'data-turn-key' ? 'active-turn' : null; },
    closest() { return this; }, querySelectorAll() { return []; },
  };
  const document = makeDocument([]);
  document.querySelectorAll = selector => selector.includes('[data-app-shell-main-surface]')
    ? [shell] : [];
  const events = [];
  let listener, nextTimer = 0;
  const timers = new Map();
  const context = {
    window: nativeWindow(), document, crypto: webcrypto, TextEncoder,
    location: { origin: 'https://chatgpt.com', href: 'https://chatgpt.com/c/active' },
    MutationObserver: class { observe() {} disconnect() {} },
    setInterval(fn) { const id = ++nextTimer; timers.set(id, fn); return id; },
    clearInterval(id) { timers.delete(id); }, setTimeout, clearTimeout,
    chrome: { runtime: { id: 'chronology-barrier', onMessage: {
      addListener(fn) { listener = fn; },
    }, async sendMessage(message) {
      events.push(message);
      if (message.type === 'bridge-tool-pending') return { id: 'barrier-1', toolIndex: 1 };
      if (message.type === 'bridge-snapshot')
        return { accepted: true, sha256: message.sha256 };
      if (message.type === 'bridge-tool-ack') return { accepted: true };
      return { ok: true };
    } } },
  };
  runInNewContext(domSource, context);
  runInNewContext(terminalSource, context);
  runInNewContext(contentSource, context);
  listener({ type: 'bridge-watch', taskId: 'active-request', knownIds: [] }, {}, () => {});
  const tick = [...timers.values()][1];
  await tick();
  assert.deepEqual(events.filter(event => ['bridge-snapshot', 'bridge-tool-ack']
    .includes(event.type)).map(event => event.type), ['bridge-snapshot', 'bridge-tool-ack']);
  assert.equal(events.find(event => event.type === 'bridge-snapshot').text,
    'Đầu tiên đọc repo');
  assert.equal(events.find(event => event.type === 'bridge-snapshot').final, false);
  assert.equal(timers.size, 2, 'MCP tool call must not prematurely finish the ChatGPT turn');
});

test('a temporary Control API outage does not fail or close an active browser tool watcher', async () => {
  const turn = { status: 'in_progress', items: [{
    type: 'chatgpt-reasoning-group', items: [
      { type: 'assistant-message', messageId: 'before-tool',
        phase: 'commentary', completed: false, content: 'Đang xử lý lệnh Shell' },
      { type: 'mcp-tool-call', callId: 'slow-tool',
        invocation: { server: 'Homegrowh', tool: 'hh_Shell' }, completed: false },
    ],
  }] };
  const shell = {
    __reactFiber$test: { memoizedProps: { entry: { id: 'still-running', turn } } },
    getAttribute(name) { return name === 'data-turn-key' ? 'still-running' : null; },
    closest() { return this; }, querySelectorAll() { return []; },
  };
  const document = makeDocument([]);
  document.querySelectorAll = selector => selector.includes('[data-app-shell-main-surface]')
    ? [shell] : [];
  let listener, attempts = 0, timerId = 0;
  const timers = new Map(), events = [];
  const context = {
    window: nativeWindow(), document, crypto: webcrypto, TextEncoder,
    location: { origin: 'https://chatgpt.com', href: 'https://chatgpt.com/c/active' },
    MutationObserver: class { observe() {} disconnect() {} },
    setInterval(fn) { timers.set(++timerId, fn); return timerId; },
    clearInterval(id) { timers.delete(id); }, setTimeout, clearTimeout,
    chrome: { runtime: { id: 'retry-watch', onMessage: {
      addListener(fn) { listener = fn; },
    }, async sendMessage(message) {
      events.push(message);
      if (message.type === 'bridge-tool-pending') {
        if (++attempts <= 2) return {
          error: 'Homegrowh Control API temporarily unreachable: Failed to fetch',
        };
        return { id: 'barrier-retry', toolIndex: 1 };
      }
      if (message.type === 'bridge-snapshot') return { accepted: true, sha256: message.sha256 };
      if (message.type === 'bridge-tool-ack') return { accepted: true };
      return { ok: true };
    } } },
  };
  runInNewContext(domSource, context);
  runInNewContext(terminalSource, context);
  runInNewContext(contentSource, context);
  listener({ type: 'bridge-watch', taskId: 'long-running', knownIds: [] }, {}, () => {});
  const tick = [...timers.values()][1];
  await tick(); await tick();
  assert.equal(timers.size, 2, 'temporary network failures cannot finish the watcher');
  assert.equal(events.some(item => item.type === 'bridge-error'), false);
  await tick();
  assert.deepEqual(events.filter(item => ['bridge-snapshot', 'bridge-tool-ack']
    .includes(item.type)).map(item => item.type), ['bridge-snapshot', 'bridge-tool-ack']);
  assert.equal(timers.size, 2, 'unfinished MCP call continues after recovery');
});

for (const interruption of ['rejected-channel', 'empty-reply', 'lost-final-ack', 'digest-mismatch']) {
  test(`watcher distinguishes Chrome transport interruption from durable failure: ${interruption}`, async () => {
    const turn = { status: 'complete', items: [{ type: 'assistant-message',
      messageId: 'final-replay', phase: 'final_answer', completed: true,
      content: 'Kết quả phải được giữ nguyên.' }] };
    const shell = {
      __reactFiber$test: { memoizedProps: { entry: { id: 'current-turn', turn } } },
      getAttribute() { return 'current-turn'; },
      closest() { return this; }, querySelectorAll() { return []; },
    };
    const document = makeDocument([]);
    document.querySelectorAll = selector => selector.includes('[data-app-shell-main-surface]') ? [shell] : [];
    let listener, interrupted = false, timerId = 0;
    const timers = new Map(), events = [];
    const context = {
      document, window: nativeWindow(), crypto: webcrypto, TextEncoder, setTimeout, clearTimeout,
      location: { origin: 'https://chatgpt.com', href: 'https://chatgpt.com/c/replay' },
      MutationObserver: class { observe() {} disconnect() {} },
      setInterval(fn) { timers.set(++timerId, fn); return timerId; },
      clearInterval(id) { timers.delete(id); },
      chrome: { runtime: { id: 'runtime-recovery', onMessage: { addListener(fn) { listener = fn; } },
        async sendMessage(message) {
          events.push(message);
          const interruptAt = interruption === 'lost-final-ack' ? 'bridge-snapshot' : 'bridge-tool-pending';
          if (!interrupted && message.type === interruptAt) {
            interrupted = true;
            if (interruption === 'empty-reply') return undefined;
            if (interruption !== 'digest-mismatch')
              throw Error('A listener indicated an asynchronous response, but the message channel closed');
          }
          if (message.type === 'bridge-snapshot') return { accepted: true,
            sha256: interruption === 'digest-mismatch' ? 'wrong-digest' : message.sha256 };
          return { ok: true };
        },
      } },
    };
    runInNewContext(domSource, context);
    runInNewContext(terminalSource, context);
    runInNewContext(contentSource, context);
    listener({ type: 'bridge-watch', taskId: 'replay-final', knownIds: [] }, {}, () => {});
    const tick = [...timers.values()][1];
    await tick();
    if (interruption === 'digest-mismatch') {
      assert.equal(timers.size, 1, 'a real integrity violation must stop the watcher');
      assert.match(events.find(event => event.type === 'bridge-error')?.error ?? '', /mismatched text digest/);
      return;
    }
    assert.equal(timers.size, 2, 'missing transport reply is not proof of model failure');
    assert.equal(events.some(event => event.type === 'bridge-error'), false);
    await tick();
    const snapshots = events.filter(event => event.type === 'bridge-snapshot');
    assert.equal(snapshots.at(-1).final, true);
    if (interruption === 'lost-final-ack') {
      assert.equal(snapshots.length, 2);
      assert.equal(snapshots[0].messageId, snapshots[1].messageId);
      assert.equal(snapshots[0].text, snapshots[1].text);
      assert.equal(snapshots[0].sha256, snapshots[1].sha256);
    }
    assert.equal(events.some(event => event.type === 'bridge-error'), false);
    assert.equal(timers.size, 1, 'only a verified final ACK disposes the watcher');
  });
}

test('native shell captures nested commentary and DIL fallback Markdown without confusing nested final with turn end', async () => {
  let listener;
  let nextTimer = 0;
  const timers = new Map(), outputs = [];
  const fallbackMarkdown = '## Tổng kết ✅\n\nDấu \\^ &#124; &amp; được giải mã.\n\n' +
    'Code `\\^ &#124; &amp;` phải giữ nguyên.\n\n' +
    'Toán \\(x^2 + y^2\\) và:\n\n\\[\n\\frac{a}{b}\n\\]\n\n' +
    '```ts\nconst marker = `A&#124;B`; // \\^ &amp;\n```\n\nHẾT-🧪';
  const markdown = '## Tổng kết ✅\n\nDấu ^ | & được giải mã.\n\n' +
    'Code `\\^ &#124; &amp;` phải giữ nguyên.\n\n' +
    'Toán \\(x^2 + y^2\\) và:\n\n\\[\n\\frac{a}{b}\n\\]\n\n' +
    '```ts\nconst marker = `A&#124;B`; // \\^ &amp;\n```\n\nHẾT-🧪';
  const turn = { status: 'in_progress', items: [
    { type: 'chatgpt-reasoning-group', items: [
      { type: 'assistant-message', messageId: 'nested-1', phase: 'commentary',
        content: 'Sẽ đọc README.md.', completed: true },
      { type: 'assistant-message', messageId: 'nested-2', phase: 'final_answer',
        content: 'Đã đọc file, đang tiếp tục kiểm tra.', completed: true },
    ] },
    { type: 'assistant-message', messageId: 'real-final', phase: 'final_answer',
      content: '::chatgpt-content-reference{type="dil" id="answer"}',
      contentReferences: [
        { type: 'dil', source_message_id: 'other-message',
          model_dil_v2: { fallbackMarkdown: 'KHÔNG ĐƯỢC XUẤT HIỆN' } },
        { type: 'dil', source_message_id: 'real-final',
          model_dil_v2: { fallbackMarkdown } },
      ],
      completed: true },
  ] };
  const shell = {
    __reactFiber$test: { memoizedProps: { entry: { id: 'native-dil-turn', turn } } },
    getAttribute(name) { return name === 'data-turn-key' ? 'native-dil-turn' : null; },
    closest() { return this; }, querySelectorAll() { return []; },
  };
  const document = makeDocument([]);
  document.querySelectorAll = selector => selector.includes('[data-app-shell-main-surface]') ? [shell] : [];
  const context = {
    document, window: nativeWindow(), crypto: webcrypto, TextEncoder,
    location: { href: 'https://chatgpt.com/c/dil', origin: 'https://chatgpt.com' },
    MutationObserver: class { observe() {} disconnect() {} },
    setInterval(fn) { const id = ++nextTimer; timers.set(id, fn); return id; },
    clearInterval(id) { timers.delete(id); },
    setTimeout, clearTimeout,
    chrome: { runtime: {
      id: 'extension-dil-test', onMessage: { addListener(fn) { listener = fn; } },
      async sendMessage(value) {
        outputs.push(value);
        return { accepted: true, sha256: value.sha256 };
      },
    } },
  };
  runInNewContext(domSource, context);
  runInNewContext(terminalSource, context);
  runInNewContext(contentSource, context);
  listener({ type: 'bridge-watch', taskId: 'dil-turn', knownIds: [] }, {}, () => {});
  const tick = [...timers.values()][1];
  const snapshots = () => outputs.filter(value => value.type === 'bridge-snapshot');
  await tick();
  assert.deepEqual(snapshots().map(value => value.messageId), ['nested-1', 'nested-2'],
    'an assistant marked final inside a reasoning group is still nonterminal commentary');
  assert.ok(snapshots().every(value => value.final === false));
  assert.equal(timers.size, 2, 'model turn remains active while its top-level final is unconfirmed');

  turn.status = 'complete';
  await tick();
  assert.deepEqual(snapshots().map(value => value.messageId), ['nested-1', 'nested-2', 'real-final']);
  assert.equal(snapshots()[2].text, markdown, 'DIL fallback Markdown is the authored source, not a reference token');
  assert.equal(snapshots()[2].final, true);
  assert.ok(snapshots().every(value => !value.text.includes('KHÔNG ĐƯỢC XUẤT HIỆN')));
  assert.equal(timers.size, 1);
});

test('confirmed native end_turn seals preceding public commentary left in_progress', async () => {
  let listener;
  let nextTimer = 0;
  const timers = new Map(), outputs = [];
  const mkMessage = (id, channel, text, status, endTurn = false) => ({
    id, channel, author: { role: 'assistant' }, status, end_turn: endTurn,
    content: { content_type: 'text', parts: [text] },
  });
  const interim = 'Mình đã mở file và bắt đầu kiểm tra.';
  const final = '## Kết luận\n\nĐã kiểm tra xong **tất cả** ✅';
  const turn = { status: 'in_progress', items: [], messages: [
    mkMessage('unfinished-commentary', 'commentary', interim, 'in_progress'),
    mkMessage('final-confirmation', 'final', final, 'in_progress'),
  ] };
  const shell = {
    __reactFiber$test: { memoizedProps: { entry: { id: 'sealing-turn', turn } } },
    getAttribute(name) { return name === 'data-turn-key' ? 'sealing-turn' : null; },
    closest() { return this; }, querySelectorAll() { return []; },
  };
  const document = makeDocument([]);
  document.querySelectorAll = selector => selector.includes('[data-app-shell-main-surface]') ? [shell] : [];
  const context = {
    document, window: nativeWindow(), crypto: webcrypto, TextEncoder,
    location: { origin: 'https://chatgpt.com', href: 'https://chatgpt.com/c/sealing' },
    MutationObserver: class { observe() {} disconnect() {} },
    setInterval(fn) { const id = ++nextTimer; timers.set(id, fn); return id; },
    clearInterval(id) { timers.delete(id); },
    setTimeout, clearTimeout,
    chrome: { runtime: {
      id: 'extension-sealing-test', onMessage: { addListener(fn) { listener = fn; } },
      async sendMessage(value) {
        outputs.push(value);
        return { accepted: true, sha256: value.sha256 };
      },
    } },
  };
  runInNewContext(domSource, context);
  runInNewContext(terminalSource, context);
  runInNewContext(contentSource, context);
  listener({ type: 'bridge-watch', taskId: 'sealing', knownIds: [] }, {}, () => {});
  const tick = [...timers.values()][1];
  const snapshots = () => outputs.filter(value => value.type === 'bridge-snapshot');
  await tick();
  turn.messages[1].status = 'finished_successfully';
  await tick();
  assert.equal(snapshots().length, 0, 'final status without end_turn is insufficient to publish a blocked turn');
  assert.equal(timers.size, 2);

  turn.messages[1].end_turn = true;
  await tick();
  assert.deepEqual(snapshots().map(value => value.messageId),
    ['unfinished-commentary', 'final-confirmation']);
  assert.deepEqual(snapshots().map(value => value.text), [interim, final]);
  assert.deepEqual(snapshots().map(value => value.final), [false, true]);
  assert.equal(turn.messages[0].status, 'in_progress', 'the test must exercise a genuinely stale interim flag');
  assert.equal(timers.size, 1);
});
