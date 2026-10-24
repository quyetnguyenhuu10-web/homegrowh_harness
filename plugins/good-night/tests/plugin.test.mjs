import { test } from "node:test";
import assert from "node:assert/strict";
import { plugin } from "../src/index.mjs";

test("panel identity and errors follow plugin contract", async () => {
  assert.deepEqual(await plugin.invoke({ api: 2 }), { pluginId: "good-night", entry: "panel.html" });
  const invalid = await plugin.invoke({ api: 3, input: { instanceId: "bad", rendererOrigin: "https://example.com" } });
  assert.equal(invalid.value, null);
  for (const key of ["source", "operation", "type", "message", "data", "causes"]) assert.ok(key in invalid.error);
  assert.equal(invalid.error.operation, "open");
  assert.equal((await plugin.invoke({ api: 1 }))[0], invalid.error);
  assert.deepEqual(await plugin.invoke({ api: 1 }), []);
});

test("open instances are isolated, duplicate opens fail and close is idempotent", async () => {
  const first = await plugin.invoke({ api: 3, input: { instanceId: "one", rendererOrigin: "http://127.0.0.1:12345" } });
  const second = await plugin.invoke({ api: 3, input: { instanceId: "two", rendererOrigin: "http://127.0.0.1:12345" } });
  try {
    assert.equal(first.ready, true); assert.equal(second.ready, true);
    assert.notEqual(first.url, second.url);
    assert.match(first.url, /^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{48}\/panel.html$/);
    assert.ok((await plugin.invoke({ api: 3, input: { instanceId: "one", rendererOrigin: "http://127.0.0.1:12345" } })).error);
  } finally {
    for (const instanceId of ["one", "two"]) assert.deepEqual(await plugin.invoke({ api: 4, input: { instanceId } }), { closed: true });
  }
  assert.deepEqual(await plugin.invoke({ api: 4, input: { instanceId: "one" } }), { closed: true });
  await plugin.invoke({ api: 1 });
});
