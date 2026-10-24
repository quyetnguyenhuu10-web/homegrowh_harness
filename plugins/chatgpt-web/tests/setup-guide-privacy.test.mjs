import { test } from "node:test";
import assert from "node:assert/strict";
import { setupStatus } from "../src/setup-panel.mjs";

test("reusable public setup never transfers local tunnel IDs, pairing-token paths, or machine paths to renderer", async () => {
  const result = await setupStatus();
  assert.equal(typeof result.tunnel.ok, "boolean");
  assert.equal(typeof result.control.ok, "boolean");
  assert.equal(typeof result.provider.ok, "boolean");
  for (const key of ["tunnelId", "tunnel_id", "tokenFile", "path", "alias"]) {
    assert.equal(Object.hasOwn(result, key), false, key + " leaked at root");
    assert.equal(Object.hasOwn(result.tunnel, key), false, key + " leaked from tunnel status");
  }
  assert.equal(/tunnel_[a-f0-9]{32}/.test(JSON.stringify(result)), false);
});
