import { test } from "node:test";
import assert from "node:assert/strict";
import { nativeSecret, TUNNEL_SECRET_ID } from "../src/secret-runtime.mjs";
import { connectSetup, connectSetupOffthread, connectionState } from "../src/setup-connection.mjs";
import { nodeRuntime, tunnelCommand } from "../src/tunnel.mjs";

test("setup connection uses the exact native lib/secrets identifier without revealing the stored key", async () => {
  assert.equal(TUNNEL_SECRET_ID, "hh/chatgpt_web");
  const before = await nativeSecret("exists");
  const state = await connectionState();
  assert.equal(state.secretId, TUNNEL_SECRET_ID);
  assert.equal(state.hasKey, before);
  assert.equal(JSON.stringify(state).includes("sk-"), false);
});

test("invalid Tunnel IDs fail before storing a secret or changing any running tunnel", async () => {
  const before = await nativeSecret("exists");
  await assert.rejects(
    connectSetup({ tunnelId: "tunnel_not_a_valid_id", apiKey: "synthetic-test-value-never-persisted" }),
    /Tunnel ID không hợp lệ/,
  );
  assert.equal(await nativeSecret("exists"), before);
  await assert.rejects(
    connectSetupOffthread({ tunnelId: "tunnel_not_a_valid_id", apiKey: "synthetic-test-value-never-persisted" }),
    /Tunnel ID không hợp lệ/,
  );
});

test("tunnel MCP stdio uses pinned Node rather than an Electron executable", () => {
  const runtime = nodeRuntime();
  assert.ok(runtime.toLowerCase().includes("node"));
  assert.ok(tunnelCommand().includes(runtime.replaceAll("\\", "\\\\")));
});
