import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexCacheDatabaseRoot } from "../dist/backend/gateway.mjs";
import { createGateway } from "../dist/backend/plugin.public.mjs";

test("Codex cache and gateway read the Setup-selected database beside Host runtimev2.toml", async () => {
  const fixture = await mkdtemp(join(tmpdir(), "hh-codex-selected-db-"));
  const configDir = join(fixture, "user config");
  const selected = join(fixture, "my conversation database");
  const runtimeConfig = join(configDir, "runtimev2.toml");
  const previousConfig = process.env.HH_RUNTIME_CONFIG_PATH;
  const previousOverride = process.env.CODEX_GATEWAY_DATABASE_ROOT;
  let gateway;
  try {
    await mkdir(configDir, { recursive: true });
    await mkdir(selected);
    await writeFile(runtimeConfig, "[runtime]\n");
    await writeFile(join(configDir, "conversation.toml"),
      `[storage]\nconversation_db_directory = ${JSON.stringify(selected.replaceAll("\\", "/"))}\n`);
    process.env.HH_RUNTIME_CONFIG_PATH = runtimeConfig;
    // An old launch environment must not supersede Setup's saved selection.
    process.env.CODEX_GATEWAY_DATABASE_ROOT = "relative-stale-database";
    assert.equal(codexCacheDatabaseRoot(), selected.replaceAll("\\", "/"));
    // Do not inject credentialManager/cacheDatabaseRoot: exercise production
    // createGateway defaults, the exact path that broke reading quota.
    gateway = createGateway({ apiKey: "isolated-codex-test-key-0123456789abcdef",
      port: 0, dataDir: join(fixture, "isolated-oauth"),
      websocketMode: "off" });
    const started = await gateway.start();
    assert.match(started.endpoint, /^http:\/\/127\.0\.0\.1:\d+\/v1\/responses$/);
    assert.equal(started.connected, false);
    await writeFile(join(configDir, "conversation.toml"),
      '[storage]\nconversation_db_directory = ""\n');
    assert.throws(() => codexCacheDatabaseRoot(), /absolute conversation database root/);
    delete process.env.HH_RUNTIME_CONFIG_PATH;
    assert.throws(() => codexCacheDatabaseRoot(), /HH_RUNTIME_CONFIG_PATH/);
  } finally {
    await gateway?.stop();
    if (previousConfig === undefined) delete process.env.HH_RUNTIME_CONFIG_PATH;
    else process.env.HH_RUNTIME_CONFIG_PATH = previousConfig;
    if (previousOverride === undefined) delete process.env.CODEX_GATEWAY_DATABASE_ROOT;
    else process.env.CODEX_GATEWAY_DATABASE_ROOT = previousOverride;
    await rm(fixture, { recursive: true, force: true });
  }
});
