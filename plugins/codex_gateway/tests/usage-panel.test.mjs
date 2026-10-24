import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { runInNewContext } from "node:vm";

// Minimal DOM harness exercises the real built contribution and async lifecycle.
class Element {
  children = []; textContent = ""; className = ""; dataset = {}; attributes = {};
  listeners = {}; scrollTop = 0; scrollHeight = 0; clientHeight = 0;
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute(name, value) { this.attributes[name] = value; }
  addEventListener(name, listener) { this.listeners[name] = listener; }
  querySelector() { return null; }
  click() { if (!this.disabled) this.listeners.click?.(); }
}
const descendants = node => [node, ...node.children.flatMap(descendants)];
const content = node => descendants(node).map(item => item.textContent).join("\n");
const click = (root, label) => {
  const node = descendants(root).find(item => item.textContent === label && item.listeners.click);
  assert.ok(node, `missing button: ${label}`); node.click();
};
const settle = () => new Promise(done => setImmediate(done));

test("Usage tab lazily fetches, keeps stale snapshots, preserves setup navigation and aborts on dispose", async () => {
  const directory = await mkdtemp(join(tmpdir(), "codex-panel-test-"));
  try {
    const outfile = join(directory, "panel.js");
    const build = spawnSync("bun", ["build", "src/panel/embedded.ts", "--target=browser",
      "--format=iife", `--outfile=${outfile}`], { cwd: resolve(import.meta.dirname, ".."), encoding: "utf8" });
    assert.equal(build.status, 0, build.stderr);
    let registration, calls = 0, fail = false, pending;
    let lastSignal;
    const root = new Element();
    runInNewContext(await readFile(outfile, "utf8"), {
      window: { hostViewRegistry: { register(entry) { registration = entry; } },
        desktopNative: { extensionSetup() { assert.fail("Usage must not run setup actions"); } } },
      document: { createElement: () => new Element(), getElementById: () => root },
      URL, AbortController, Intl, Date,
      fetch: async (url, options) => {
        calls++; lastSignal = options.signal;
        assert.equal(url.href, "http://127.0.0.1:12345/private-instance/usage");
        assert.equal(options.credentials, "omit");
        if (calls === 3) return new Promise(done => { pending = done; });
        return { ok: true, json: async () => fail ? { value: null, error: { message: "HTTP 429" } } : {
          error: null, value: { fetchedAt: 1000, plan: "plus", limitReached: false,
            fiveHour: { usedPercent: 25, remainingPercent: 75, resetsAt: Date.now() + 100000 }, weekly: null },
        } };
      },
    });
    const dispose = registration.mount({ runtimeId: "root", assetBase: "http://127.0.0.1:12345/private-instance/" });
    assert.equal(calls, 0, "mount is text-only");
    click(root, "Usage");
    assert.match(content(root), /Đang tải/);
    await settle();
    assert.equal(calls, 1); assert.match(content(root), /75% còn lại/);
    assert.match(content(root), /Chưa có dữ liệu hạn mức này/);
    click(root, "Cài đặt"); assert.match(content(root), /Thêm Codex Extension/);
    click(root, "Usage"); assert.equal(calls, 1, "snapshot survives tab changes");
    fail = true; click(root, "Tải lại quota"); await settle();
    assert.match(content(root), /HTTP 429/); assert.match(content(root), /dữ liệu cũ/);
    assert.match(content(root), /75% còn lại/);
    click(root, "Tải lại quota");
    click(root, "Cài đặt"); click(root, "Usage"); assert.equal(calls, 3, "no overlapping fetches");
    dispose(); assert.equal(lastSignal.aborted, true);
    pending({ ok: true, json: async () => ({ value: null, error: { message: "late reply" } }) });
    await settle(); assert.equal(root.children.length, 0, "late reply never remounts disposed view");
  } finally { await rm(directory, { recursive: true, force: true }); }
});
