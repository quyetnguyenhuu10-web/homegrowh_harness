import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { runInNewContext } from "node:vm";

class Element {
  children = []; textContent = ""; className = ""; dataset = {}; attributes = {};
  listeners = {}; disabled = false;
  constructor(tag = "div") { this.tagName = tag.toUpperCase(); }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute(name, value) { this.attributes[name] = value; }
  addEventListener(name, listener) { this.listeners[name] = listener; }
  removeEventListener(name, listener) { if (this.listeners[name] === listener) delete this.listeners[name]; }
  show() { this.shown = true; }
  showModal() { throw Error("Codex confirmation escaped into the Host top layer"); }
  focus() { this.focused = true; }
}
const nodes = node => [node, ...node.children.flatMap(nodes)];
const press = (root, label) => {
  const found = nodes(root).find(node =>
    (node.textContent === label || node.attributes["aria-label"] === label) &&
    node.listeners.click && !node.disabled);
  assert.ok(found, "Expected clickable button: " + label);
  found.listeners.click();
};
const readAllQuotas = root => {
  press(root, "Tùy chọn Codex");
  press(root, "Đọc lại tất cả hạn mức");
};
const addAccount = root => {
  press(root, "Tùy chọn Codex");
  press(root, "Thêm tài khoản");
};
const accountCard = (root, label) => {
  const card = nodes(root).find(node => node.className === "cw-account-card" &&
    nodes(node).some(child => child.textContent === label));
  assert.ok(card, "Expected account card: " + label);
  return card;
};
const accountAction = (root, label, action) => {
  if (!["Đọc lại quota", "Chọn tài khoản", "Xóa"].includes(action)) press(accountCard(root, label), "Tùy chọn tài khoản");
  press(accountCard(root, label), action);
};
const flush = async () => { for (let i = 0; i < 16; i++) await new Promise(done => setImmediate(done)); };
const a = "a".repeat(64), b = "b".repeat(64);
const authorize_url = "https://auth.openai.com/oauth/authorize?state=test-state&code_challenge=test-challenge&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback";
const usage = id => ({ fetchedAt: 1000, plan: "plus", limitReached: false,
  fiveHour: { usedPercent: id === a ? 25 : 50, remainingPercent: id === a ? 75 : 50, resetsAt: null },
  weekly: { usedPercent: 30, remainingPercent: 70, resetsAt: null } });
async function mount(handler, copyText = async () => {}, openExternal = async () => {}, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), "codex-panel-"));
  const output = join(directory, "bundle.js");
  const build = spawnSync("bun", ["build", "src/ui/embedded.public.ts", "--target=browser",
    "--format=iife", `--outfile=${output}`], { cwd: resolve(import.meta.dirname, ".."), encoding: "utf8" });
  assert.equal(build.status, 0, build.stderr);
  const root = new Element();
  const animations = [], timers = new Map(), intervals = new Map();
  let timerId = 0;
  const createElement = tag => {
    const node = new Element(tag);
    if (options.animations) node.animate = (frames, timing) => {
      const animation = { node, frames, timing: { ...timing }, currentTime: 0, rates: [], onfinish: null, cancelled: false,
        updatePlaybackRate(rate) { this.rates.push(rate); },
        effect: { updateTiming(value) { Object.assign(animation.timing, value); } },
        cancel() { this.cancelled = true; },
        finish() { this.onfinish?.(); },
      };
      animations.push(animation); return animation;
    };
    return node;
  };
  let registration;
  runInNewContext(await readFile(output, "utf8"), {
    window: { hostViewRegistry: { register(value) { registration = value; }, openExternalUrl: openExternal },
      matchMedia: () => ({ matches: !!options.reducedMotion, addEventListener() {}, removeEventListener() {} }) },
    document: { createElement, createElementNS: (_ns, tag) => createElement(tag), getElementById: () => root },
    setTimeout(fn, delay) { const id = ++timerId; timers.set(id, { fn, delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
    setInterval(fn, delay) { const id = ++timerId; intervals.set(id, { fn, delay }); return id; },
    clearInterval(id) { intervals.delete(id); },
    fetch: async (url, options = {}) => {
      const result = await handler(new URL(url.href || String(url)), options);
      return result instanceof Response ? result : Response.json({ value: result, error: null });
    },
    AbortController, URL, Intl, Date,
    navigator: { clipboard: { writeText: copyText } },
  });
  const dispose = registration.mount({ runtimeId: "root", assetBase: "http://127.0.0.1:12345/panel/" });
  await flush();
  return { root, dispose, animations, timers, intervals,
    completeAnimations() { for (const animation of animations) if (!animation.cancelled) animation.finish(); },
    cleanup: () => rm(directory, { recursive: true, force: true }) };
}
test("Codex account cards display independent quota and only switch through explicit Connect", async () => {
  const calls = []; let selected = a;
  const view = await mount(async (url, options) => {
    const route = url.pathname.split("/").at(-1);
    calls.push({ route, method: options.method || "GET" });
    if (route === "accounts") return { accounts: [
      { id: a, label: "account-a", selected: selected === a, hasCredentials: true },
      { id: b, label: "account-b", selected: selected === b, hasCredentials: true },
    ], selectedAccountId: selected, running: true, verified: true, ownedByPanel: true };
    if (route === "usage") return usage(url.searchParams.get("accountId"));
    if (route === "action") {
      const command = JSON.parse(options.body);
      calls.at(-1).action = command.method;
      if (command.method === "status")
        return { running: true, verified: true, ownedByPanel: true };
      return { authorize_url };
    }
    if (route === "select") { selected = options.body; return { selectedAccountId: selected }; }
    if (route === "clear-selection") { selected = null; return { selectedAccountId: null }; }
    throw Error("Unexpected route: " + url);
  });
  try {
    assert.equal(nodes(view.root).filter(node => node.className === "cw-account-card").length, 2);
    assert.equal(nodes(view.root).filter(node => node.className === "cw-accounts-grid").length, 1);
    assert.equal(nodes(view.root).filter(node => node.textContent === "Tài khoản Codex").length, 0,
      "the redundant account-section title is removed");
    assert.equal(nodes(view.root).filter(node => node.className === "cw-usage-heading").length, 0,
      "the standalone refresh heading is removed");
    assert.equal(nodes(view.root).filter(node => node.className === "cw-tabs").length, 0);
    assert.equal(nodes(view.root).filter(node => node.className === "cw-account-tick").length, 1);
    assert.ok(nodes(accountCard(view.root, "account-a")).some(node =>
      node.className === "cw-account-tick" && node.textContent === "✓"));
    assert.equal(nodes(view.root).filter(node => node.textContent === "Đang sử dụng").length, 0);
    assert.equal(nodes(view.root).filter(node => node.className === "cw-overline").length, 0,
      "header only shows the active account name without an extra caption");
    assert.equal(nodes(view.root).filter(node => node.className === "cw-add-account").length, 0,
      "Add Account does not take up a separate panel row");
    press(view.root, "Tùy chọn Codex");
    const headerMenu = nodes(view.root).find(node => node.className === "cw-header");
    assert.equal(nodes(headerMenu).find(node => node.attributes["aria-label"] === "Tùy chọn Codex")?.textContent,
      "⋯", "header uses a compact three-dot glyph");
    const options = nodes(headerMenu).find(node => node.className === "cw-menu-popup");
    assert.deepEqual(options.children.map(child => child.textContent),
      ["Thêm tài khoản", "Làm mới", "Đọc lại tất cả hạn mức"],
      "header menu owns adding accounts, reloading accounts and refreshing every quota");
    press(view.root, "Tùy chọn Codex");
    assert.equal(calls.filter(item => item.route === "usage").length, 2,
      "mounting the panel reads every account quota");
    readAllQuotas(view.root); await flush();
    assert.ok(nodes(view.root).some(node => node.textContent.includes("75% còn lại")));
    assert.ok(nodes(view.root).some(node => node.textContent.includes("50% còn lại")));
    assert.equal(selected, a, "mounting never auto-switches account");
    accountAction(view.root, "account-b", "Chọn tài khoản"); await flush();
    assert.equal(selected, b);
    assert.deepEqual(calls.filter(item => item.action).map(item => item.action), [],
      "UI sends Select intent, never orchestrates key/start policy");
    assert.equal(calls.filter(item => item.route === "select").length, 1);
    const quotaReads = calls.filter(item => item.route === "usage").length;
    addAccount(view.root); await flush();
    assert.deepEqual(calls.filter(item => item.action).map(item => item.action), ["add_account"]);
    assert.equal(calls.filter(item => item.route === "usage").length, quotaReads,
      "Add Account does not re-check quota");
    assert.equal(nodes(view.root).find(node => node.attributes["aria-label"] === "Liên kết đăng nhập OAuth")?.value, authorize_url);
    assert.equal(selected, b, "OAuth login initiation does not change selected account");
    accountAction(view.root, "account-b", "Bỏ chọn"); await flush();
    assert.equal(selected, null, "Clear selection is explicit and keeps both accounts in the list");
    assert.equal(nodes(view.root).filter(node => node.className === "cw-account-card").length, 2);
    view.dispose(); assert.equal(view.root.children.length, 0);
  } finally { await view.cleanup(); }
});
test("Codex three-dot button and menus use compact UI dimensions", async () => {
  const css = await readFile(resolve(import.meta.dirname, "../src/ui/embedded.css"), "utf8");
  assert.match(css, /\.cw-menu-toggle\s*\{[^}]*width:24px; height:24px;/);
  assert.match(css, /\.cw-menu-popup\s*\{[^}]*min-width:160px; max-width:min\(210px,/);
  assert.match(css, /\.cw-menu-popup\s*\{[^}]*border:0;/,
    "header and account dropdowns share the borderless menu popup");
  assert.match(css, /\.cw-menu-item\s*\{[^}]*padding:6px 8px;/);
  assert.match(css, /\.cw-header\s*\{[^}]*height:36px;/,
    "Codex matches the 36px Open File header");
  assert.match(css, /\.cw-header\s*\{[^}]*background:var\(--cw-base\);/,
    "header shares the body's base surface rather than the old chrome color");
  assert.match(css, /\.cw-brand-name\s*\{[^}]*font-size:13px;/);
});
test("mount renders a skeleton until the account list loads", async () => {
  let resolveAccounts;
  const pending = new Promise(done => { resolveAccounts = done; });
  const view = await mount(async url => {
    if (url.pathname.endsWith("accounts")) return pending;
    if (url.pathname.endsWith("usage")) return usage(a);
    throw Error("Unexpected route");
  });
  try {
    assert.equal(nodes(view.root).filter(node =>
      node.className === "cw-account-card cw-skeleton-card").length, 2);
    assert.ok(nodes(view.root).some(node => node.className === "cw-skeleton cw-skeleton--heading"));
    resolveAccounts({ accounts: [{ id: a, label: "Account", selected: true, hasCredentials: true }],
      selectedAccountId: a, running: true, verified: true, ownedByPanel: true });
    await flush();
    assert.equal(nodes(view.root).filter(node =>
      node.className === "cw-account-card cw-skeleton-card").length, 0);
    assert.ok(nodes(view.root).some(node => node.textContent === "75% còn lại"));
  } finally { view.dispose(); await view.cleanup(); }
});
test("quotas load sequentially; each finished account replaces only its own skeleton", async () => {
  let finishA, finishB;
  const first = new Promise(done => { finishA = done; });
  const second = new Promise(done => { finishB = done; });
  const order = [];
  const view = await mount(async url => {
    if (url.pathname.endsWith("accounts")) return { accounts: [
      { id: a, label: "First", selected: false, hasCredentials: true },
      { id: b, label: "Second", selected: false, hasCredentials: true },
    ], selectedAccountId: null, running: true, verified: true, ownedByPanel: true };
    if (url.pathname.endsWith("usage")) {
      const id = url.searchParams.get("accountId");
      order.push(id);
      return id === a ? first : second;
    }
    throw Error("Unexpected route");
  });
  try {
    assert.deepEqual(order, [a], "second account is not requested before first settles");
    assert.equal(nodes(accountCard(view.root, "First")).filter(node =>
      node.className === "cw-quota-skeleton").length, 1);
    assert.equal(nodes(accountCard(view.root, "Second")).filter(node =>
      node.className === "cw-quota-skeleton").length, 1);
    finishA(usage(a)); await flush();
    assert.deepEqual(order, [a, b]);
    assert.ok(nodes(accountCard(view.root, "First")).some(node => node.textContent === "75% còn lại"));
    assert.equal(nodes(accountCard(view.root, "First")).filter(node =>
      node.className === "cw-quota-skeleton").length, 0);
    assert.equal(nodes(accountCard(view.root, "Second")).filter(node =>
      node.className === "cw-quota-skeleton").length, 1);
    assert.equal(nodes(view.root).filter(node => node.className === "cw-account-tick").length, 0,
      "reading quotas does not select an account");
    finishB(usage(b)); await flush();
    assert.ok(nodes(accountCard(view.root, "Second")).some(node => node.textContent === "50% còn lại"));
    assert.equal(nodes(accountCard(view.root, "Second")).filter(node =>
      node.className === "cw-quota-skeleton").length, 0);
  } finally { view.dispose(); await view.cleanup(); }
});
test("a failed quota request does not block later account cards", async () => {
  const error = { source: "codex_gateway", operation: "read_usage", type: "http_error",
    message: "Account A unavailable", data: [{ status_code: 429 }], causes: [] };
  const order = [];
  const view = await mount(async url => {
    if (url.pathname.endsWith("accounts")) return { accounts: [
      { id: a, label: "Unavailable", selected: false, hasCredentials: true },
      { id: b, label: "Available", selected: false, hasCredentials: true },
    ], selectedAccountId: null, running: true, verified: true };
    if (url.pathname.endsWith("usage")) {
      const id = url.searchParams.get("accountId"); order.push(id);
      return id === a ? Response.json({ value: null, error }, { status: 429 }) : usage(b);
    }
    throw Error("Unexpected route");
  });
  try {
    assert.deepEqual(order, [a, b]);
    assert.ok(nodes(accountCard(view.root, "Unavailable")).some(node =>
      node.textContent.includes("Không đọc được hạn mức")));
    assert.ok(nodes(accountCard(view.root, "Available")).some(node =>
      node.textContent === "50% còn lại"));
    assert.equal(nodes(view.root).filter(node => node.attributes.role === "alert").length, 0,
      "background quota errors stay local to their cards");
  } finally { view.dispose(); await view.cleanup(); }
});
test("new Free account displays its 30-day quota instead of empty 5-hour/weekly cards", async () => {
  const calls = [];
  const view = await mount(async (url) => {
    const route = url.pathname.split("/").at(-1);
    calls.push(route);
    if (route === "accounts") return { accounts: [{ id: a, label: "new-free", selected: true,
      hasCredentials: true }], selectedAccountId: a, running: true, verified: true, ownedByPanel: true };
    if (route === "usage") return { fetchedAt: 1000, plan: "free", limitReached: false,
      fiveHour: null, weekly: null,
      windows: [{ durationSeconds: 2592000, usedPercent: 2, remainingPercent: 98, resetsAt: null }] };
    throw Error("Unexpected route: " + route);
  });
  try {
    assert.deepEqual(calls, ["accounts", "usage"], "mount reads the new Free account's quota");
    accountAction(view.root, "new-free", "Đọc lại quota"); await flush();
    assert.deepEqual(calls, ["accounts", "usage", "usage"],
      "per-card quota refresh does not re-fetch the global account list");
    assert.ok(nodes(view.root).some(node => node.textContent === "30 ngày"));
    assert.ok(nodes(view.root).some(node => node.textContent === "98% còn lại"));
    assert.equal(nodes(view.root).filter(node => node.className === "cw-quota-card").length, 1,
      "Free returns just one actual 30-day limit");
    assert.ok(nodes(view.root).some(node => node.className === "cw-plan" &&
      node.textContent === "Nguồn hạn mức: Gói Free"));
    assert.equal(nodes(view.root).filter(node => node.className === "cw-quota-used").length, 0);
    assert.equal(nodes(view.root).filter(node => node.className === "cw-quota-reset").length, 0);
    assert.equal(nodes(view.root).filter(node => node.className === "cw-quota-card" &&
      nodes(node).some(child => child.tagName === "PROGRESS")).length, 0);
    assert.equal(nodes(view.root).filter(node =>
      /^(Credits|Manage usage)$/.test(node.textContent)).length, 0);
    assert.ok(!nodes(view.root).some(node => node.textContent === "5 giờ"));
    assert.ok(!nodes(view.root).some(node => node.textContent === "Hằng tuần"));
    assert.ok(!nodes(view.root).some(node => node.textContent === "Chưa có dữ liệu"));
    assert.equal(nodes(view.root).filter(node => node.attributes.role === "alert").length, 0);
  } finally { view.dispose(); await view.cleanup(); }
});
test("header reads all quotas while each card icon below limits reads only its own account", async () => {
  const fetched = [];
  const view = await mount(async url => {
    const route = url.pathname.split("/").at(-1);
    if (route === "accounts") return { accounts: [
      { id: a, label: "Free account", selected: true, hasCredentials: true },
      { id: b, label: "Plus account", selected: false, hasCredentials: true },
    ], selectedAccountId: a, running: true, verified: true, ownedByPanel: true };
    if (route === "usage") {
      const id = url.searchParams.get("accountId");
      fetched.push(id);
      return id === a
        ? { fetchedAt: 1000, plan: "free", limitReached: false, fiveHour: null, weekly: null,
            windows: [{ durationSeconds: 2592000, usedPercent: 2, remainingPercent: 98, resetsAt: null }] }
        : { ...usage(b), windows: [
            { durationSeconds: 18000, usedPercent: 50, remainingPercent: 50, resetsAt: null },
            { durationSeconds: 604800, usedPercent: 30, remainingPercent: 70, resetsAt: null },
          ] };
    }
    throw Error("Unexpected route: " + route);
  });
  try {
    assert.ok(nodes(view.root).some(node => node.textContent === "Free account" &&
      node.className === "cw-brand-name"), "header shows the actually selected account");
    assert.deepEqual(fetched, [a, b], "mount reads both accounts in order");
    press(accountCard(view.root, "Free account"), "Tùy chọn tài khoản");
    const menu = nodes(accountCard(view.root, "Free account"))
      .find(node => node.className === "cw-menu-popup");
    assert.deepEqual(menu.children.map(child => child.textContent),
      ["Bỏ chọn", "Đổi tên"]);
    const card = accountCard(view.root, "Free account");
    const actions = card.children.find(node => node.className === "cw-quota-actions");
    assert.ok(card.children.indexOf(actions) > card.children.findIndex(node => node.className === "cw-account-quotas"));
    assert.equal(card.children.at(-1), actions, "icon toolbar is the bottom-most card region");
    assert.equal(actions.children.length, 4);
    assert.deepEqual(actions.children.map(node => node.attributes["aria-label"]), ["Chọn tài khoản", "Đọc lại quota", "Lượt đặt lại hạn mức", "Xóa"]);
    for (const action of actions.children) {
      assert.equal(action.textContent, "");
      assert.ok(nodes(action).some(node => node.tagName === "SVG" && node.attributes.width === "18"));
    }
    const refresh = actions.children[1];
    assert.equal(refresh.attributes["aria-label"], "Đọc lại quota");
    assert.equal(refresh.textContent, "", "quota refresh is icon-only");
    assert.ok(nodes(refresh).some(node => node.tagName === "CIRCLE" && node.attributes.cx === "12" && node.attributes.cy === "12"),
      "refresh icon has a centered coin");
    const refreshSvg = nodes(refresh).find(node => node.tagName === "SVG");
    assert.equal(refreshSvg.attributes.width, "18");
    assert.equal(refreshSvg.attributes.height, "18");
    assert.equal(refreshSvg.attributes.stroke, "currentColor");
    press(accountCard(view.root, "Free account"), "Đọc lại quota"); await flush();
    assert.deepEqual(fetched, [a, b, a]);
    assert.equal(nodes(accountCard(view.root, "Free account"))
      .filter(node => node.className === "cw-quota-card").length, 1);
    assert.equal(nodes(accountCard(view.root, "Plus account"))
      .filter(node => node.className === "cw-quota-card").length, 2);
    readAllQuotas(view.root); await flush();
    assert.deepEqual(fetched, [a, b, a, a, b]);
    assert.equal(nodes(accountCard(view.root, "Free account"))
      .filter(node => node.className === "cw-quota-card").length, 1);
    assert.equal(nodes(accountCard(view.root, "Plus account"))
      .filter(node => node.className === "cw-quota-card").length, 2);
    assert.ok(nodes(accountCard(view.root, "Plus account")).some(node =>
      node.className === "cw-plan" && node.textContent === "Nguồn hạn mức: Gói Plus"));
  } finally { view.dispose(); await view.cleanup(); }
});
test("per-card refresh retains percentage nodes and accelerates the same sweep when replacement arrives", async () => {
  let finish, reads = 0;
  const delayed = new Promise(done => { finish = done; });
  const view = await mount(async url => {
    if (url.pathname.endsWith("accounts")) return { accounts: [
      { id: a, label: "Percent only", selected: true, hasCredentials: true },
    ], selectedAccountId: a, running: true, verified: true };
    if (url.pathname.endsWith("usage")) return ++reads === 1 ? usage(a) : delayed;
    throw Error("Unexpected route");
  }, undefined, undefined, { animations: true });
  try {
    view.completeAnimations();
    const original = nodes(accountCard(view.root, "Percent only"))
      .find(node => node.className === "cw-quota-value" && node.textContent === "75% còn lại");
    assert.equal(original?.dataset.refreshing, undefined);
    accountAction(view.root, "Percent only", "Đọc lại quota"); await flush();
    assert.equal(reads, 2);
    const card = accountCard(view.root, "Percent only");
    const values = nodes(card).filter(node => node.className === "cw-quota-value");
    assert.deepEqual(values.map(node => node.textContent), ["75% còn lại", "70% còn lại"],
      "preserve actual old percentages while loading");
    assert.ok(values.every(node => node.dataset.refreshing === "true"),
      "only percentage nodes receive sweep state");
    assert.ok(nodes(card).filter(node => node.className === "cw-quota-cap" ||
      node.className === "cw-plan" || node.className === "cw-account-info")
      .every(node => node.dataset.refreshing === undefined),
      "the plan, labels and card are not animated");
    const running = view.animations.filter(animation => !animation.cancelled);
    assert.equal(running.length, 2);
    for (const animation of running) animation.currentTime = 1200;
    finish({ ...usage(a), fiveHour: { usedPercent: 32, remainingPercent: 68, resetsAt: null } });
    await flush();
    const updated = nodes(accountCard(view.root, "Percent only"))
      .filter(node => node.className === "cw-quota-value");
    assert.deepEqual(updated.map(node => node.textContent), ["68% còn lại", "70% còn lại"]);
    assert.equal(updated[0], original, "the same glyph node survives every repaint");
    assert.ok(updated.every(node => node.dataset.refreshing === "true" && node.dataset.finishing === "true"),
      "new data is shown immediately while the remaining sweep accelerates");
    assert.equal(view.animations.filter(animation => !animation.cancelled).length, 2, "no replacement animation");
    for (const animation of running) {
      assert.equal(animation.currentTime, 1200, "completion preserves phase");
      assert.equal(animation.rates.at(-1), 2400 / 550);
      assert.equal(animation.timing.iterations, 1, "finish at the next boundary, not a fresh pass");
    }
    assert.ok([...view.timers.values()].every(timer => Math.abs(timer.delay - 315) < .001));
    view.completeAnimations();
    assert.ok(updated.every(node => node.dataset.refreshing === undefined && node.dataset.finishing === undefined));
    assert.equal(view.timers.size, 0);
  } finally { view.dispose(); await view.cleanup(); }
});
test("refresh all sweeps every old percentage, then restores each card independently", async () => {
  let finishA, finishB;
  const deferredA = new Promise(done => { finishA = done; });
  const deferredB = new Promise(done => { finishB = done; });
  const reads = { [a]: 0, [b]: 0 };
  const view = await mount(async url => {
    if (url.pathname.endsWith("accounts")) return { accounts: [
      { id: a, label: "First account", selected: false, hasCredentials: true },
      { id: b, label: "Second account", selected: false, hasCredentials: true },
    ], selectedAccountId: null, running: true, verified: true };
    if (url.pathname.endsWith("usage")) {
      const id = url.searchParams.get("accountId");
      return ++reads[id] === 1 ? usage(id) : id === a ? deferredA : deferredB;
    }
    throw Error("Unexpected route");
  }, undefined, undefined, { animations: true });
  view.completeAnimations();
  const percentageNodes = label => nodes(accountCard(view.root, label))
    .filter(node => node.className === "cw-quota-value");
  try {
    readAllQuotas(view.root); await flush();
    assert.deepEqual(reads, { [a]: 2, [b]: 1 }, "all-account reads remain sequential");
    assert.deepEqual(percentageNodes("First account").map(node => node.textContent),
      ["75% còn lại", "70% còn lại"]);
    assert.deepEqual(percentageNodes("Second account").map(node => node.textContent),
      ["50% còn lại", "70% còn lại"]);
    assert.ok([...percentageNodes("First account"), ...percentageNodes("Second account")]
      .every(node => node.dataset.refreshing === "true"));
    finishA({ ...usage(a), fiveHour: { usedPercent: 32, remainingPercent: 68, resetsAt: null } });
    await flush();
    assert.deepEqual(reads, { [a]: 2, [b]: 2 });
    assert.equal(percentageNodes("First account")[0].textContent, "68% còn lại");
    assert.ok(percentageNodes("First account").every(node => node.dataset.finishing === "true"));
    for (const animation of view.animations)
      if (animation.node.dataset.finishing === "true") animation.finish();
    assert.ok(percentageNodes("First account").every(node => node.dataset.refreshing === undefined));
    assert.ok(percentageNodes("Second account").every(node => node.dataset.refreshing === "true"));
    finishB({ ...usage(b), fiveHour: { usedPercent: 44, remainingPercent: 56, resetsAt: null } });
    await flush();
    assert.equal(percentageNodes("Second account")[0].textContent, "56% còn lại");
    assert.ok(percentageNodes("Second account").every(node => node.dataset.finishing === "true"));
    view.completeAnimations();
    assert.ok(percentageNodes("Second account").every(node => node.dataset.refreshing === undefined));
  } finally { view.dispose(); await view.cleanup(); }
});
test("Refresh All begins percentage sweep before its account-list request returns", async () => {
  let releaseList, lists = 0;
  const heldList = new Promise(done => { releaseList = done; });
  const listing = { accounts: [
    { id: a, label: "Click-time account", selected: true, hasCredentials: true },
  ], selectedAccountId: a, running: true, verified: true };
  const view = await mount(async url => {
    if (url.pathname.endsWith("accounts")) return ++lists === 1 ? listing : heldList;
    if (url.pathname.endsWith("usage")) return usage(a);
    throw Error("Unexpected route");
  });
  try {
    readAllQuotas(view.root);
    assert.equal(lists, 2);
    const oldValue = nodes(accountCard(view.root, "Click-time account"))
      .find(node => node.className === "cw-quota-value");
    assert.equal(oldValue.textContent, "75% còn lại");
    assert.equal(oldValue.dataset.refreshing, "true",
      "sweep starts immediately, without waiting for account metadata");
    assert.ok(nodes(accountCard(view.root, "Click-time account"))
      .filter(node => node.className === "cw-plan").every(node => !node.dataset.refreshing));
    releaseList(listing); await flush();
    assert.ok(nodes(accountCard(view.root, "Click-time account"))
      .filter(node => node.className === "cw-quota-value")
      .every(node => node.dataset.refreshing === undefined));
  } finally { view.dispose(); await view.cleanup(); }
});
test("quota loading gradient is clipped to percentage glyphs and global background matches chat", async () => {
  const css = await readFile(resolve(import.meta.dirname, "../src/ui/embedded.css"), "utf8");
  const chatCss = await readFile(resolve(import.meta.dirname,
    "../../../package/chat-ui-react/src/presentation/chat_container/theme.css"), "utf8");
  assert.match(chatCss, /--md-conversation-bg:\s*#101010;/);
  assert.match(css, /--cw-base:#101010;/);
  assert.match(css, /--cw-chrome:var\(--cw-base\);/,
    "Codex tab and footer background must match its chat-colored base");
  assert.match(css, /\.cw-account-quotas \.cw-quota-value\[data-refreshing="true"\]\s*\{[^}]*background-clip:text;/);
  assert.doesNotMatch(css, /animation:cw-quota-value-sweep/,
    "the script-owned animation must not compete with a restarted CSS animation");
  assert.match(css, /@media \(prefers-reduced-motion:reduce\)[\s\S]*\.cw-account-quotas \.cw-quota-value\[data-refreshing="true"\]/);
  assert.doesNotMatch(css, /\.cw-account-card\[data-refreshing/);
});
test("a previous account's HTTP 429 quota does not block opening a fresh OAuth login", async () => {
  const calls = [];
  const error429 = { source: "codex_gateway", operation: "read_usage", type: "http_error",
    message: "5-hour quota exhausted", data: [{ status_code: 429 }], causes: [] };
  const view = await mount(async (url, options) => {
    const route = url.pathname.split("/").at(-1);
    if (route === "accounts") return { accounts: [{ id: a, label: "old account", selected: true,
      hasCredentials: true }], selectedAccountId: a, running: true, verified: true, ownedByPanel: true };
    if (route === "usage") { calls.push("usage"); return Response.json({ value: null, error: error429 }, { status: 429 }); }
    if (route === "action") {
      calls.push(JSON.parse(options.body).method);
      return { authorize_url };
    }
    throw Error("Unexpected route");
  });
  try {
    assert.deepEqual(calls, ["usage"], "panel reads quota on mount even if the previous account is limited");
    assert.equal(nodes(view.root).filter(node => node.attributes.role === "alert").length, 0);
    addAccount(view.root); await flush();
    assert.deepEqual(calls, ["usage", "add_account"], "Add Account must not fetch quota again");
    assert.ok(nodes(view.root).some(node => node.textContent.includes("Đã yêu cầu hệ điều hành mở trình duyệt")));
    assert.ok(!nodes(view.root).some(node => node.textContent.includes("Đã mở trình duyệt")),
      "attempting to launch a process is not evidence a browser opened");
    assert.equal(nodes(view.root).find(node => node.attributes["aria-label"] === "Liên kết đăng nhập OAuth")?.value, authorize_url);
    assert.equal(nodes(view.root).filter(node => node.attributes.role === "alert").length, 0);
    assert.ok(!nodes(view.root).some(node => node.textContent.includes("Không đọc được quota tài khoản này")),
      "OAuth view must not show unrelated quota errors");
    press(view.root, "Tùy chọn Codex");
    assert.equal(nodes(view.root).find(node => node.textContent === "Đọc lại tất cả hạn mức")?.disabled, true,
      "quota refresh is not available during OAuth setup");
    press(view.root, "Đóng liên kết"); await flush();
    readAllQuotas(view.root); await flush();
    assert.deepEqual(calls, ["usage", "add_account", "usage"]);
    assert.ok(nodes(view.root).some(node => node.textContent.includes("Không đọc được quota tài khoản này")));
  } finally { view.dispose(); await view.cleanup(); }
});
test("failed OS browser opening exposes a copyable real OAuth URL instead of reporting opened", async () => {
  let copied = "", usageCalls = 0;
  const launchError = { source: "codex_gateway", operation: "open_oauth_browser",
    type: "system_error", message: "No desktop access", data: [{ code: "EACCES" }], causes: [] };
  const view = await mount(async (url, options) => {
    const route = url.pathname.split("/").at(-1);
    if (route === "accounts") return { accounts: [], selectedAccountId: null,
      running: true, verified: true, ownedByPanel: true };
    if (route === "action") {
      assert.equal(JSON.parse(options.body).method, "add_account");
      return { authorize_url };
    }
    if (route === "usage") { usageCalls++; throw Error("Unexpected quota request"); }
    throw Error("Unexpected route: " + route);
  }, async value => { copied = value; }, async () => { throw launchError; });
  try {
    addAccount(view.root); await flush();
    const link = nodes(view.root).find(node => node.attributes["aria-label"] === "Liên kết đăng nhập OAuth");
    assert.equal(link?.value, authorize_url);
    assert.equal(link?.readOnly, true);
    assert.ok(nodes(view.root).some(node => node.textContent.includes("Không mở được trình duyệt")));
    assert.ok(!nodes(view.root).some(node => node.textContent.includes("Đã mở trình duyệt")));
    assert.equal(usageCalls, 0);
    press(view.root, "Sao chép liên kết"); await flush();
    assert.equal(copied, authorize_url);
    assert.ok(nodes(view.root).some(node => node.textContent === "Đã sao chép"));
  } finally { view.dispose(); await view.cleanup(); }
});

test("rename and remove require explicit UI actions and never auto-connect another account", async () => {
  const entries = [{ id: a, label: "A" }, { id: b, label: "B" }];
  let selected = a, renameCalls = 0, removeCalls = 0;
  const view = await mount(async (url, options) => {
    const route = url.pathname.split("/").at(-1);
    if (route === "accounts") return { accounts: entries.map(item => ({ ...item,
      selected: item.id === selected, hasCredentials: true })), selectedAccountId: selected,
      running: false, verified: false, ownedByPanel: false };
    if (route === "rename") {
      const { id, label } = JSON.parse(options.body);
      entries.find(item => item.id === id).label = label; renameCalls++;
      return { renamed: id };
    }
    if (route === "remove") {
      const index = entries.findIndex(item => item.id === options.body);
      entries.splice(index, 1); if (selected === options.body) selected = null;
      removeCalls++; return { removed: options.body };
    }
    throw Error("Unexpected route: " + route);
  });
  try {
    accountAction(view.root, "A", "Đổi tên");
    const input = nodes(view.root).find(node => node.attributes["aria-label"] === "Tên hiển thị tài khoản");
    assert.ok(input);
    input.value = "Công việc"; input.listeners.input();
    press(view.root, "Lưu tên"); await flush();
    assert.equal(renameCalls, 1);
    assert.ok(nodes(view.root).some(node => node.textContent === "Công việc"));
    accountAction(view.root, "Công việc", "Xóa");
    assert.equal(removeCalls, 0);
    const dialog = nodes(view.root).find(node => node.tagName === "DIALOG");
    assert.ok(dialog?.shown);
    assert.equal(dialog.attributes["aria-modal"], "false");
    assert.ok(nodes(view.root).some(node => node.className === "cw-confirm-overlay" && node.children.includes(dialog)));
    assert.ok(!nodes(accountCard(view.root, "Công việc")).includes(dialog));
    assert.ok(nodes(dialog)
      .some(node => node.textContent.includes("Thao tác không thể hoàn tác.")));
    assert.ok(nodes(dialog).find(node => node.textContent === "Hủy xóa").focused);
    let prevented = false;
    dialog.listeners.keydown({ key: "Escape", preventDefault() { prevented = true; }, stopPropagation() {} });
    assert.ok(prevented);
    assert.equal(nodes(view.root).some(node => node.tagName === "DIALOG"), false);
    assert.equal(removeCalls, 0, "Escape only cancels");
    accountAction(view.root, "Công việc", "Xóa");
    press(view.root, "Hủy xóa");
    assert.equal(removeCalls, 0, "Cancel never deletes");
    accountAction(view.root, "Công việc", "Xóa");
    press(view.root, "Xác nhận xóa"); await flush();
    assert.equal(removeCalls, 1);
    assert.equal(selected, null);
    assert.equal(entries.length, 1);
  } finally { view.dispose(); await view.cleanup(); }
});
test("saved OAuth accounts read quota on mount without selecting an account, starting the gateway if needed", async () => {
  const calls = [];
  let running = false;
  const view = await mount(async (url, options) => {
    const route = url.pathname.split("/").at(-1);
    calls.push(route);
    if (route === "accounts") return { accounts: [
      { id: a, label: "persisted-account", selected: false, hasCredentials: true },
    ], selectedAccountId: null, running, verified: running, ownedByPanel: running };
    if (route === "action") {
      assert.equal(JSON.parse(options.body).method, "start");
      running = true;
      return { running: true, verified: true, started: true };
    }
    if (route === "select") { assert.equal(options.body, a); running = true; return { selected: a }; }
    if (route === "usage") { assert.equal(running, true); return usage(a); }
    throw Error("Unexpected route " + route);
  });
  try {
    assert.deepEqual(calls, ["accounts", "action", "accounts", "usage"]);
    assert.equal(calls.filter(route => route === "select").length, 0,
      "auto-reading quota must not select a model account");
    assert.ok(nodes(view.root).some(node => node.textContent.includes("75% còn lại")));
    assert.ok(!nodes(view.root).some(node => node.textContent.includes("Gateway chưa chạy")));
    assert.equal(nodes(view.root).filter(node => node.className === "cw-account-tick").length, 0);
    assert.equal(nodes(view.root).filter(node => node.attributes.role === "alert").length, 0);
    press(view.root, "Tùy chọn Codex");
    press(view.root, "Làm mới"); await flush();
    assert.equal(calls.filter(route => route === "usage").length, 1,
      "Làm mới refreshes account metadata but does not read usage again");
    accountAction(view.root, "persisted-account", "Chọn tài khoản"); await flush();
    assert.equal(calls.filter(route => route === "select").length, 1);
    assert.equal(calls.filter(route => route === "usage").length, 1,
      "Connecting an account does not implicitly read quota");
    accountAction(view.root, "persisted-account", "Đọc lại quota"); await flush();
    assert.equal(calls.filter(route => route === "usage").length, 2);
    assert.ok(nodes(view.root).some(node => node.textContent.includes("75% còn lại")));
  } finally { view.dispose(); await view.cleanup(); }
});

test("Codex UI displays the backend refusal for an externally managed gateway", async () => {
  const calls = [];
  const view = await mount(async (url, options) => {
    const route = url.pathname.split("/").at(-1);
    if (route === "accounts") return { accounts: [], running: true, verified: true,
      ownedByPanel: false, selectedAccountId: null };
    if (route === "action") {
      const method = JSON.parse(options.body).method; calls.push(method);
      return Response.json({ value: null, error: {
        source: "codex_gateway", operation: "add_account", type: "state_error",
        message: "Gateway đang thuộc tiến trình khác; không được tự chiếm quyền.", data: [], causes: [],
      } }, { status: 409 });
    }
    throw Error("Unexpected route");
  });
  try {
    addAccount(view.root); await flush();
    assert.deepEqual(calls, ["add_account"]);
    assert.ok(nodes(view.root).some(node => node.textContent.includes("tiến trình khác")));
  } finally { view.dispose(); await view.cleanup(); }
});

const nestedError = { source: "codex_gateway", operation: "read_usage", type: "dependency_error",
  message: "Không đọc được quota", data: [{ account: "test" }], causes: [
    { source: "network", operation: "read", type: "system_error", message: "Socket reset",
      data: [{ code: "ECONNRESET", path: "quota", status_code: 429 }], causes: [] },
  ] };
test("quota failure keeps stale snapshot and full error details/copy/dismiss survive repaint", async () => {
  let broken = false, copied = "";
  const view = await mount(async url => {
    if (url.pathname.endsWith("accounts")) return { accounts: [
      { id: a, label: "test-account", selected: true, hasCredentials: true },
    ], selectedAccountId: a, running: true, verified: true, ownedByPanel: true };
    if (broken) return Response.json({ value: null, error: nestedError }, { status: 409 });
    return usage(a);
  }, async raw => { copied = raw; });
  try {
    accountAction(view.root, "test-account", "Đọc lại quota"); await flush();
    broken = true; accountAction(view.root, "test-account", "Đọc lại quota"); await flush();
    assert.ok(nodes(view.root).some(node => node.textContent.includes("75% còn lại")));
    assert.ok(nodes(view.root).some(node => node.textContent.includes("dữ liệu lần trước")));
    assert.ok(nodes(view.root).some(node => node.attributes.role === "alert"));
    press(view.root, "Xem chi tiết lỗi");
    const pre = nodes(view.root).find(node => node.textContent.includes('"causes"'));
    assert.deepEqual(JSON.parse(pre.textContent), nestedError);
    press(view.root, "Sao chép lỗi"); await flush();
    assert.deepEqual(JSON.parse(copied), nestedError);
    accountAction(view.root, "test-account", "Đọc lại quota"); await flush();
    assert.equal(nodes(view.root).filter(node => node.className === "cw-error-banner").length, 1,
      "deduplicate same failure instead of stacking on every refresh");
    press(view.root, "Đóng thông báo lỗi");
    assert.equal(nodes(view.root).filter(node => node.className === "cw-error-banner").length, 0);
  } finally { view.dispose(); await view.cleanup(); }
});

test("late request failure after dispose cannot resurrect a banner or send another command", async () => {
  let finish, calls = 0;
  const pending = new Promise(done => { finish = done; });
  const view = await mount(async () => { calls++; return pending; });
  view.dispose();
  finish(Response.json({ value: null, error: nestedError }, { status: 409 }));
  await flush();
  assert.equal(view.root.children.length, 0); assert.equal(calls, 1);
  await view.cleanup();
});

test("non-JSON HTTP errors and unavailable clipboard are visible, not flattened or unhandled", async () => {
  const view = await mount(async () => new Response("panel unavailable", { status: 503 }),
    async () => { throw Error("Clipboard denied"); });
  try {
    press(view.root, "Xem chi tiết lỗi");
    const detail = nodes(view.root).find(node => node.textContent.includes('"status_code"'));
    const error = JSON.parse(detail.textContent);
    assert.equal(error.type, "http_error"); assert.equal(error.data[0].status_code, 503);
    assert.equal(error.data[0].body, "panel unavailable");
    assert.equal(error.causes.length, 1);
    press(view.root, "Sao chép lỗi"); await flush();
    assert.ok(nodes(view.root).some(node => node.textContent === "Không thể sao chép lỗi"));
  } finally { view.dispose(); await view.cleanup(); }
});


test("a fast initial quota read gives each new percentage one accelerated pass; lost finish events have a bounded cleanup", async () => {
  const view = await mount(async url => {
    if (url.pathname.endsWith("accounts")) return { accounts: [
      { id: a, label: "Fast quota", selected: true, hasCredentials: true },
    ], selectedAccountId: a, running: true, verified: true };
    if (url.pathname.endsWith("usage")) return usage(a);
    throw Error("Unexpected route");
  }, undefined, undefined, { animations: true });
  try {
    assert.equal(view.animations.length, 2);
    for (const animation of view.animations) {
      assert.equal(animation.timing.duration, 2400);
      assert.equal(animation.timing.iterations, 1);
      assert.equal(animation.rates.at(-1), 2400 / 550);
      assert.equal(animation.node.dataset.finishing, "true");
    }
    assert.ok([...view.timers.values()].every(timer => timer.delay === 590));
    for (const timer of [...view.timers.values()]) timer.fn();
    assert.equal(view.timers.size, 0);
    assert.ok(view.animations.every(animation => animation.cancelled && !animation.node.dataset.refreshing));
  } finally { view.dispose(); await view.cleanup(); }
});

test("refresh during accelerated completion keeps its phase, and an old completion cannot end the newer read", async () => {
  let finish, reads = 0;
  const pending = new Promise(done => { finish = done; });
  const view = await mount(async url => {
    if (url.pathname.endsWith("accounts")) return { accounts: [
      { id: a, label: "Restart quota", selected: true, hasCredentials: true },
    ], selectedAccountId: a, running: true, verified: true };
    if (url.pathname.endsWith("usage")) return ++reads === 1 ? usage(a) : pending;
    throw Error("Unexpected route");
  }, undefined, undefined, { animations: true });
  try {
    const original = [...view.animations], staleFinish = original.map(animation => animation.onfinish);
    for (const animation of original) animation.currentTime = 2400 * 3 + 600;
    accountAction(view.root, "Restart quota", "Đọc lại quota"); await flush();
    assert.equal(view.animations.length, 2, "reuse the same animations rather than resetting the phase");
    for (const animation of original) {
      assert.equal(animation.currentTime, 7800);
      assert.equal(animation.rates.at(-1), 1);
      assert.equal(animation.timing.iterations, Infinity);
      assert.equal(animation.node.dataset.finishing, undefined);
    }
    finish(usage(a)); await flush();
    for (const animation of original) {
      assert.equal(animation.timing.iterations, 4);
      assert.equal(animation.currentTime, 7800);
      assert.equal(animation.rates.at(-1), 2400 / 550);
      assert.equal(animation.node.dataset.finishing, "true");
    }
    for (const callback of staleFinish) callback();
    assert.ok(original.every(animation => !animation.cancelled && animation.node.dataset.finishing === "true"));
    const callbacks = original.map(animation => animation.onfinish);
    view.dispose();
    assert.equal(view.timers.size, 0);
    assert.ok(original.every(animation => animation.cancelled));
    for (const callback of callbacks) callback();
    assert.equal(view.root.children.length, 0, "late animation completion never resurrects a disposed panel");
  } finally { view.dispose(); await view.cleanup(); }
});

test("failed quota reads keep stale values but still accelerate the outstanding sweep to completion", async () => {
  let reads = 0;
  const failure = { source: "quota", operation: "fetch", type: "http_error", message: "Quota unavailable",
    data: [{ status: 429 }], causes: [] };
  const view = await mount(async url => {
    if (url.pathname.endsWith("accounts")) return { accounts: [
      { id: a, label: "Failed quota", selected: true, hasCredentials: true },
    ], selectedAccountId: a, running: true, verified: true };
    if (url.pathname.endsWith("usage")) return ++reads === 1 ? usage(a)
      : Response.json({ value: null, error: failure }, { status: 429 });
    throw Error("Unexpected route");
  }, undefined, undefined, { animations: true });
  try {
    view.completeAnimations();
    accountAction(view.root, "Failed quota", "Đọc lại quota"); await flush();
    const values = nodes(accountCard(view.root, "Failed quota")).filter(node => node.className === "cw-quota-value");
    assert.deepEqual(values.map(node => node.textContent), ["75% còn lại", "70% còn lại"]);
    assert.ok(values.every(node => node.dataset.finishing === "true"));
    assert.ok(nodes(view.root).some(node => node.textContent.includes("Quota unavailable")), "failure stays visible");
    view.completeAnimations();
    assert.ok(values.every(node => !node.dataset.refreshing));
  } finally { view.dispose(); await view.cleanup(); }
});

test("gateway preparation failure also completes pending sweeps instead of leaving them running forever", async () => {
  let lists = 0, reads = 0;
  const view = await mount(async (url, options) => {
    if (url.pathname.endsWith("accounts")) return { accounts: [
      { id: a, label: "Stopped gateway", selected: true, hasCredentials: true },
    ], selectedAccountId: a, running: ++lists === 1, verified: lists === 1 };
    if (url.pathname.endsWith("usage")) { reads++; return usage(a); }
    if (url.pathname.endsWith("action")) return Response.json({ value: null, error: {
      source: "gateway", operation: "start", type: "state_error", message: "Cannot start gateway", data: [], causes: [],
    } }, { status: 409 });
    throw Error("Unexpected route " + options.method);
  }, undefined, undefined, { animations: true });
  try {
    view.completeAnimations();
    readAllQuotas(view.root); await flush();
    assert.equal(reads, 1, "failed preparation must not invent another quota read");
    const values = nodes(accountCard(view.root, "Stopped gateway")).filter(node => node.className === "cw-quota-value");
    assert.ok(values.every(node => node.dataset.finishing === "true"));
    view.completeAnimations();
    assert.ok(values.every(node => !node.dataset.refreshing));
  } finally { view.dispose(); await view.cleanup(); }
});

test("reduced motion skips percentage animation and does not delay quota updates", async () => {
  let reads = 0;
  const view = await mount(async url => {
    if (url.pathname.endsWith("accounts")) return { accounts: [
      { id: a, label: "Reduced motion", selected: true, hasCredentials: true },
    ], selectedAccountId: a, running: true, verified: true };
    if (url.pathname.endsWith("usage")) { reads++; return usage(a); }
    throw Error("Unexpected route");
  }, undefined, undefined, { animations: true, reducedMotion: true });
  try {
    accountAction(view.root, "Reduced motion", "Đọc lại quota"); await flush();
    assert.equal(reads, 2);
    assert.equal(view.animations.length, 0);
    assert.equal(view.timers.size, 0);
    assert.ok(nodes(view.root).filter(node => node.className === "cw-quota-value")
      .every(node => !node.dataset.refreshing));
  } finally { view.dispose(); await view.cleanup(); }
});

for (const failConsume of [false, true]) test("banked reset requires explicit selection/confirmation and never retries: " + failConsume, async () => {
  let consumes = 0, usageReads = 0;
  const view = await mount(async (url, options) => {
    const route = url.pathname.split("/").at(-1);
    if (route === "accounts") return { accounts: [{ id: a, label: "Reset account", selected: false }], selectedAccountId: null, running: true, verified: true };
    if (route === "usage") { usageReads++; return usage(a); }
    if (route === "resets") return { availableCount: 1, requestId: "12345678-1234-4234-8234-123456789012", credits: [{ id: "reset-1", title: "Full reset", expiresAt: null }] };
    if (route === "consume_reset") {
      consumes++;
      assert.equal(url.searchParams.get("accountId"), a);
      assert.deepEqual(JSON.parse(options.body), { requestId: "12345678-1234-4234-8234-123456789012", creditId: "reset-1" });
      if (failConsume) throw Error("lost response");
      return { code: "reset" };
    }
    throw Error("Unexpected route: " + route);
  });
  try {
    press(accountCard(view.root, "Reset account"), "Lượt đặt lại hạn mức"); await flush();
    assert.equal(consumes, 0, "opening only reads reset details");
    const dialog = nodes(view.root).find(node => node.tagName === "DIALOG");
    assert.ok(dialog?.shown);
    assert.equal(dialog.attributes["aria-modal"], "false");
    assert.ok(nodes(view.root).some(node => node.className === "cw-confirm-overlay" && node.children.includes(dialog)));
    assert.ok(!nodes(accountCard(view.root, "Reset account")).includes(dialog));
    assert.ok(nodes(dialog).some(node => node.textContent === "Tài khoản: Reset account"));
    const confirm = () => nodes(view.root).find(node => node.textContent === "Xác nhận dùng một lượt");
    assert.equal(confirm().disabled, true, "nothing is selected by default");
    press(view.root, "Full reset — Hết hạn: Chưa xác định");
    assert.equal(consumes, 0, "selection does not spend a reset");
    press(view.root, "Xác nhận dùng một lượt"); await flush();
    assert.equal(consumes, 1);
    if (failConsume) { assert.equal(confirm().disabled, true); assert.equal(usageReads, 1); }
    else { assert.equal(usageReads, 2); assert.equal(confirm(), undefined); }
  } finally { view.dispose(); await view.cleanup(); }
});

test("opening panel and refreshing quota read the banked reset summary in the same usage request", async () => {
  let count = 3, reads = 0;
  const view = await mount(async url => {
    const route = url.pathname.split("/").at(-1);
    if (route === "accounts") return { accounts: [{ id: a, label: "Reset summary", selected: false }], selectedAccountId: null, running: true, verified: true };
    if (route === "usage") { reads++; return { ...usage(a), resetAvailableCount: count }; }
    throw Error("Unexpected separate request: " + route);
  });
  const summary = () => nodes(accountCard(view.root, "Reset summary")).find(node => node.className === "cw-quota-card cw-reset-summary");
  try {
    assert.equal(reads, 1);
    assert.ok(nodes(summary()).some(node => node.textContent === "Lượt đặt lại"));
    assert.ok(nodes(summary()).some(node => node.textContent === "3 lượt còn lại"));
    count = 0; press(view.root, "Đọc lại quota"); await flush();
    assert.equal(reads, 2);
    assert.ok(nodes(summary()).some(node => node.textContent === "0 lượt còn lại"));
  } finally { view.dispose(); await view.cleanup(); }
});

test("active Codex account quota refreshes once a minute and stops after clearing selection", async () => {
  let hasSelection = true; const reads = [];
  const view = await mount(async url => {
    if (url.pathname.endsWith("accounts")) return {accounts: [
      {id:a,label:"Active",selected:hasSelection,hasCredentials:true},
      {id:b,label:"Stored",selected:false,hasCredentials:true},
    ],selectedAccountId:hasSelection?a:null,running:true,verified:true};

    if (url.pathname.endsWith("usage")) {
      reads.push(url.searchParams.get("accountId")); return usage(a);
    }
    if (url.pathname.endsWith("clear-selection")) {
      hasSelection=false; return {selectedAccountId:null};
    }
    throw Error("Unexpected request");
  });
  try {
    const poll=[...view.intervals.values()].find(timer=>timer.delay===60000);
    assert.ok(poll);
    const before=reads.length; poll.fn(); await flush();
    assert.deepEqual(reads.slice(before), [a]);

    accountAction(view.root,"Active","Bỏ chọn"); await flush();
    const stopped=reads.length; poll.fn(); await flush();
    assert.equal(reads.length,stopped);
  } finally {
    view.dispose();
    assert.equal(view.intervals.size,0);
    await view.cleanup();
  }
});

