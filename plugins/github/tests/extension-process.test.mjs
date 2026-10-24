import { test } from "node:test";
import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createProcessBuffer } from "../../../package/plugin/runtime/process_buffer.mjs";

test("Host-owned Git worker serves embedded UI through buffered IPC", async () => {
  const worker = createProcessBuffer(new URL("../../../package/plugin/runtime/managed_worker.mjs", import.meta.url), {
    args: [fileURLToPath(new URL("../plugin.json", import.meta.url)), "parallel"],
  });
  const invoke = async (api, input) => {
    const result = await worker.invoke({ api, input });
    assert.equal(result.error, null);
    return result.value;
  };
  try {
  const descriptor = await invoke(2, {});
  assert.deepEqual(descriptor, { pluginId: "github", entry: "panel.html" });
  const instanceId = randomUUID();
  const repositoryPath = resolve(fileURLToPath(new URL("../../../", import.meta.url)));
  const opened = await invoke(3, { instanceId, repositoryPath });
  try {
    assert.equal(opened.ready, true);
    const url = new URL(opened.url);
    assert.equal(url.hostname, "127.0.0.1");
    const api = new URL("api", opened.url);
    const response = await fetch(api, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ operation: "repository_status", args: {} }) });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.error, null);
    assert.equal(result.value.git, true);
    assert.equal(result.value.root.path, repositoryPath);
    const assets = await fetch(opened.url);
    assert.equal(assets.status, 200);
    assert.match(await assets.text(), /html/i);
  } finally {
    assert.deepEqual(await invoke(5, { instanceId }), { closed: true });
  }
  } finally { worker.close(); }
});
