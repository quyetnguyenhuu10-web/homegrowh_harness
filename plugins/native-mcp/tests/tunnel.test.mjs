import { test } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { loadTunnelConfig, buildMcpCommand, startTunnel, statusTunnel, stopTunnel } from "../src/tunnel.ts";

const config = loadTunnelConfig(resolve(import.meta.dirname, "../tunnel.toml"));
const id = config.tunnelId;

function simulate(sourceRunning = true) {
  const events = [];
  const aliases = [{ alias: config.sourceAlias, tunnel_id: id }];
  const running = new Map([[config.sourceAlias, sourceRunning]]);
  const client = {
    list: () => aliases,
    status: alias => ({ running: running.get(alias) ?? false,
      healthy: running.get(alias) ?? false, ready: running.get(alias) ?? false }),
    stop(alias) { events.push("stop:" + alias); running.set(alias, false); },
    connect(tunnelId, file) {
      assert.equal(tunnelId, id);
      assert.equal(file, "private-fixture-path");
      assert.equal(running.get(config.sourceAlias), false);
      events.push("connect:" + config.alias);
      running.set(config.alias, true);
      aliases.push({ alias: config.alias, tunnel_id: id });
    },
  };
  return { events, aliases, client, running };
}

test("tunnel TOML is distinct from the app MCP registry and targets stdio directly", () => {
  assert.match(config.tunnelId, /^tunnel_[a-f0-9]{32}$/);
  assert.equal(config.credentialSignature, "hh/chatgpt_web");
  assert.equal(config.sourceAlias, "homegrowh-harness-web");
  assert.equal(config.alias, "homegrowh-native-mcp");
  assert.equal(config.serverConfig, resolve(import.meta.dirname, "../config.toml"));
  assert.equal(config.credentialHelper, resolve(import.meta.dirname, "../native-mcp-tunnel-secret.exe"));
  const command = buildMcpCommand(config);
  assert.ok(command.includes("server.public.ts"));
  assert.ok(command.includes("config.toml"));
  assert.ok(!command.includes("mcp-stdio.ts"));
  assert.ok(!command.includes("configs/mcp.toml"));
});

test("switch stops old tunnel before connecting standalone MCP on same ID", async () => {
  const fixture = simulate(true);
  const result = await startTunnel(config, { client: fixture.client,
    withKey: fn => fn({ savedId: id, keyFile: "private-fixture-path" }) });
  assert.deepEqual(fixture.events, ["stop:" + config.sourceAlias, "connect:" + config.alias]);
  assert.equal(result.tunnelId, id);
  assert.equal(result.chatgptWebDisconnected, true);
  assert.equal(statusTunnel(config, fixture.client).connected, true);
  assert.equal(statusTunnel(config, fixture.client).chatgptWebRunning, false);
  assert.equal(stopTunnel(config, fixture.client).stopped, true);
});

test("key/ID mismatch never stops old tunnel or connects the new one", async () => {
  const fixture = simulate(true);
  await assert.rejects(startTunnel(config, { client: fixture.client,
    withKey: fn => fn({ savedId: "tunnel_" + "b".repeat(32), keyFile: "fixture" }) }),
  /different tunnel ID/);
  assert.deepEqual(fixture.events, []);
  assert.equal(fixture.running.get(config.sourceAlias), true);
});

test("colliding active third-party alias blocks switch without effects", async () => {
  const fixture = simulate(false);
  fixture.aliases.push({ alias: "another-runtime", tunnel_id: id });
  fixture.running.set("another-runtime", true);
  await assert.rejects(startTunnel(config, { client: fixture.client,
    withKey: fn => fn({ savedId: id, keyFile: "fixture" }) }), /Another runtime/);
  assert.deepEqual(fixture.events, []);
});

test("TOML tunnel ID is authoritative even if source alias is stale", async () => {
  const fixture = simulate(true);
  fixture.aliases[0].tunnel_id = "tunnel_" + "b".repeat(32);
  await assert.rejects(startTunnel(config, { client: fixture.client,
    withKey: fn => fn({ savedId: id, keyFile: "fixture" }) }), /Configured tunnel ID differs/);
  assert.deepEqual(fixture.events, []);
});

test("native MCP starts from configured ID without requiring the old alias", async () => {
  const fixture = simulate(false);
  fixture.aliases.splice(0, 1);
  const result = await startTunnel(config, { client: fixture.client,
    withKey: fn => fn({ savedId: id, keyFile: "private-fixture-path" }) });
  assert.equal(result.tunnelId, config.tunnelId);
  assert.deepEqual(fixture.events, ["connect:" + config.alias]);
});

test("cannot stop unrelated tunnel when native alias has different ID", () => {
  const fixture = simulate(false);
  fixture.aliases.push({ alias: config.alias, tunnel_id: "tunnel_" + "b".repeat(32) });
  assert.throws(() => stopTunnel(config, fixture.client), /different tunnel ID/);
  assert.deepEqual(fixture.events, []);
});
