import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { createProcessBuffer } from "../../../package/plugin/runtime/process_buffer.mjs";
import { checkSource } from "../scripts/check-source.ts";

const repository = resolve(import.meta.dirname, "../../..");
const electron = createRequire(resolve(repository, "host/desktop/package.json"))("electron") as string;
const runtime = () => createProcessBuffer(pathToFileURL(resolve(repository,
  "host/desktop/runtime/managed_worker.mjs")), {
  args: [resolve(repository, "plugins/browser/plugin.json"), "serial"],
  executable: electron, electron: true,
});

test("independent Electron Browser process serves its panel and releases its HTTP listener", async t => {
  const backend = runtime();
  t.after(() => backend.close());
  const invoke = async (api: number, input: Record<string, string> = {}) => {
    const result = await backend.invoke({ api, input }) as { value: unknown; error: unknown };
    assert.equal(result.error, null);
    return result.value;
  };
  assert.deepEqual(await invoke(2), { pluginId: "browser", entry: "panel.html" });
  const instanceId = "browser-process-test";
  const rendererOrigin = "http://127.0.0.1:22344";
  const opened = await invoke(3, { instanceId, rendererOrigin }) as {
    ready: boolean; url: string;
  };
  assert.equal(opened.ready, true);
  try {
    const panel = await fetch(opened.url);
    assert.equal(panel.status, 200);
    assert.match(await panel.text(), /Browser Extension/);
    assert.equal(panel.headers.get("access-control-allow-origin"), rendererOrigin);
    const base = new URL("./", opened.url);
    const script = await fetch(new URL("embedded.js", base));
    assert.equal(script.status, 200);
    assert.match(await script.text(), /hostViewRegistry\.register/);
    const css = await fetch(new URL("embedded.css", base));
    assert.equal(css.status, 200);
    assert.equal((await fetch(new URL("unknown.js", base))).status, 404);
  } finally {
    assert.deepEqual(await invoke(4, { instanceId }), { closed: true });
  }
});

test("Browser alone persists ten newest search keywords and isolates its history endpoint", async () => {
  const profile = await mkdtemp(join(tmpdir(), "hh-browser-history-"));
  const origin = "http://127.0.0.1:22344";
  const previous = process.env.HH_BROWSER_PROFILE_DIR;
  const launch = async () => {
    process.env.HH_BROWSER_PROFILE_DIR = profile;
    const backend = runtime();
    try {
      const result = await backend.invoke({ api: 2, input: {} }) as { error: unknown };
      assert.equal(result.error, null);
      return backend;
    } finally {
      if (previous === undefined) delete process.env.HH_BROWSER_PROFILE_DIR;
      else process.env.HH_BROWSER_PROFILE_DIR = previous;
    }
  };
  let backend = await launch();
  try {
    const open = async (instanceId: string) => {
      const result = await backend.invoke({ api: 3, input: { instanceId, rendererOrigin: origin } }) as {
        value: { url: string }; error: unknown;
      };
      assert.equal(result.error, null);
      return new URL("recent-searches", result.value.url);
    };
    const headers = { Origin: origin, "Content-Type": "text/plain;charset=UTF-8" };
    const get = async (url: URL): Promise<string[]> => {
      const response = await fetch(url, { headers: { Origin: origin } });
      assert.equal(response.status, 200);
      return response.json() as Promise<string[]>;
    };
    const put = async (url: URL, value: string) => {
      const response = await fetch(url, { method: "POST", headers, body: value });
      assert.equal(response.status, 200);
      return response.json() as Promise<string[]>;
    };
    const url = await open("search-history-first");
    assert.deepEqual(await get(url), []);
    assert.equal((await fetch(url)).status, 403);
    for (let i = 1; i <= 12; i++) await put(url, "keyword " + i);
    assert.deepEqual(await get(url), Array.from({ length: 10 }, (_, i) => "keyword " + (12 - i)));
    await put(url, " KEYWORD 5 ");
    const expected = ["KEYWORD 5", ...Array.from({ length: 10 }, (_, i) => "keyword " + (12 - i))
      .filter(term => term !== "keyword 5")].slice(0, 10);
    assert.deepEqual(await get(url), expected);
    assert.deepEqual(JSON.parse(await readFile(join(profile, "recent-searches.json"), "utf8")), expected);
    await backend.invoke({ api: 4, input: { instanceId: "search-history-first" } });
    await backend.close();
    backend = await launch();
    const restored = await open("search-history-second");
    assert.deepEqual(await get(restored), expected);
    await backend.invoke({ api: 4, input: { instanceId: "search-history-second" } });
  } finally {
    await backend.close();
    await rm(profile, { recursive: true, force: true });
  }
});

test("Browser rejects JS/MJS/CJS files outside generated dist", async () => {
  await checkSource();
  const root = await mkdtemp(join(tmpdir(), "hh-browser-typescript-"));
  try {
    await writeFile(join(root, "illegal.mjs"), "export const illegal = true;");
    await assert.rejects(checkSource(root), /TypeScript source/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Browser Electron backend owns its uninstall API without asking Host to delete data", async t => {
  const backend = runtime();
  t.after(() => backend.close());
  const result = await backend.invoke({ api: 5, input: {} }) as { value: unknown; error: unknown };
  assert.equal(result.error, null);
  assert.deepEqual(result.value, { uninstalled: true, message: "Đã gỡ Browser" });
  const { readFile } = await import("node:fs/promises");
  assert.doesNotMatch(await readFile(new URL("../src/index.ts", import.meta.url), "utf8"),
    /import\(["']electron["']\)|from ["']electron["']/);
});
