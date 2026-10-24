import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import { createProcessBuffer } from "../../../package/plugin/runtime/process_buffer.mjs";

test("Host-created worker runs provider and embedded panel through one isolated process buffer", async (t) => {
  const manifest = JSON.parse(await readFile(new URL("../plugin.json", import.meta.url), "utf8"));
  assert.equal(manifest.execution.entry, "./src/index.mjs");

  // Capture the actual fork, rather than adding diagnostic APIs to the public
  // plugin contract. Node's named ESM export is synchronized before import.
  const nativeFork = childProcess.fork;
  const children = [];
  childProcess.fork = (...args) => {
    const child = nativeFork(...args);
    children.push(child);
    return child;
  };
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.fork = nativeFork;
    syncBuiltinESMExports();
  });
  const worker = createProcessBuffer(new URL("../../../package/plugin/runtime/managed_worker.mjs", import.meta.url), {
    args: [fileURLToPath(new URL("../plugin.json", import.meta.url)), "parallel"],
  });
  t.after(() => worker.close());
  const invoke = async (api, input) => {
    const result = await worker.invoke({ api, input });
    assert.equal(result.error, null);
    return result.value;
  };

  // Concurrent IPC replies must be correlated to their requested APIs, and
  // a slow request must not impose a global execution lock on other actions.
  const [models, description, status] = await Promise.all([
    invoke(13, {}),
    invoke(14, {}),
    invoke(2, {}),
  ]);
  assert.equal(children.length, 1);
  assert.ok(Number.isInteger(children[0].pid));
  assert.notEqual(children[0].pid, process.pid);
  assert.deepEqual(description, { pluginId: "chatgpt-web", entry: "panel.html" });
  assert.ok(models.value.some(model => model.model_id === "chatgpt-web-cos/native-mcp"));
  assert.equal(models.error, null);
  assert.equal(status.value.running, false);
  assert.equal(status.error, null);

  const instanceId = `process-buffer-${randomUUID()}`;
  const origin = "http://127.0.0.1:31000";
  let opened = false;
  try {
    const panel = await invoke(15, { instanceId, rendererOrigin: origin });
    opened = true;
    assert.equal(panel.ready, true);
    assert.match(panel.url, /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{48}\/panel\.html$/);
    const response = await fetch(panel.url, { headers: { Origin: origin } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), origin);
    assert.match(await response.text(), /html|script/i);
    assert.equal(children.length, 1, "all panel and provider actions reuse the same process");
  } finally {
    if (opened) {
      assert.deepEqual(await invoke(16, { instanceId }), { closed: true });
    }
  }
});
