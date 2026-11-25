import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { join, resolve, relative, sep, isAbsolute } from "node:path";
import { sourceRoot } from "./audit.mjs";

const directoryIndex = process.argv.indexOf("--directory");
const nameIndex = process.argv.indexOf("--name");
const name = nameIndex < 0 ? "win-x64-portable" : process.argv[nameIndex + 1];
if (directoryIndex < 0 && !/^[a-z0-9][a-z0-9-]{0,79}$/.test(name))
  throw new Error("Invalid release name");
const stage = directoryIndex < 0
  ? resolve(sourceRoot, "build/release-dist", name)
  : resolve(process.argv[directoryIndex + 1] ?? "");
const within = relative(resolve(sourceRoot, "build/release-dist"), stage);
if (!within || within === ".." || within.startsWith(".." + sep) || isAbsolute(within))
  throw new Error("Codex smoke must run within the build/release-dist test area");

const app = join(stage, "resources/app");
const native = join(stage, "resources/runtime/bin/homegrowth_harness.exe");
const node = join(stage, "resources/runtime/bin/node/node.exe");
const credential = join(app, "plugins/codex_gateway/dist/backend/local-credential.public.mjs");
const helper = join(app, "plugins/codex_gateway/dist/backend/native-credential.mjs");
const cache = join(app, "plugins/codex_gateway/dist/backend/cache_state.mjs");
const gatewayModule = join(app, "plugins/codex_gateway/dist/backend/gateway.mjs");
const pluginModule = join(app, "plugins/codex_gateway/dist/backend/plugin.public.mjs");
const credentialsModule = join(app, "plugins/codex_gateway/dist/backend/credentials.mjs");
const processBufferModule = join(app, "package/plugin/runtime/process_buffer.mjs");
const managedWorker = join(app, "host/desktop/runtime/managed_worker.mjs");
const manifest = join(app, "plugins/codex_gateway/plugin.json");
const devScript = join(app, "scripts/runtime-install.mjs");
for (const file of [node, native, credential, helper, cache, gatewayModule, pluginModule,
  credentialsModule, processBufferModule, managedWorker, manifest])
  assert.ok(existsSync(file), `Missing packaged artifact ${file}`);
assert.equal(existsSync(devScript), false, "Development runtime-install.mjs must not be needed");
assert.doesNotMatch(await readFile(credential, "utf8"), /scripts\/runtime-install\.mjs/);

// Run with the Node shipped in the installer and without developer search
// paths. Loading the credential module must not perform any OAuth mutation.
const script = `
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import assert from "node:assert/strict";
const credential = await import(pathToFileURL(process.argv[1]));
const runtime = await import(pathToFileURL(process.argv[2]));
const cache = await import(pathToFileURL(process.argv[5]));
const gatewayRuntime = await import(pathToFileURL(process.argv[6]));
const plugin = await import(pathToFileURL(process.argv[9]));
const credentialOwner = await import(pathToFileURL(process.argv[10]));
const { createProcessBuffer } = await import(pathToFileURL(process.argv[11]));
assert.equal(typeof credential.ensureLocalCredential, "function");
const selected = runtime.readCredentialCommand(process.argv[3]);
assert.equal(selected.executable, resolve(process.argv[4]));
assert.deepEqual(selected.args, ["--", "credential"]);
assert.equal(resolve(cache.codexCacheDatabaseRoot()), resolve(process.argv[7]));
const gateway = gatewayRuntime.createGateway({
  apiKey: "isolated-codex-test-key-0123456789abcdef",
  port: 0,
  dataDir: resolve(process.argv[8]),
  websocketMode: "off",
});
try {
  const started = await gateway.start();
  const endpoint = new URL(started.endpoint);
  assert.equal(endpoint.hostname, "127.0.0.1");
  assert.equal(endpoint.pathname, "/v1/responses");
  assert.ok(Number(endpoint.port) > 0);
  assert.equal(started.connected, false);
} finally {
  await gateway.stop();
}
// Exercise the exact quota failure path through the packaged plugin,
// credential owner, local HTTP gateway and an isolated fake upstream.
// Never read/modify the user's real OAuth vault or make an upstream request.
const localKey = "isolated-codex-test-key-0123456789abcdef";
const vault = credentialOwner.createCredentialManager({
  localApiKey: localKey, dataDir: resolve(process.argv[8]),
});
const tokenPayload = Buffer.from(JSON.stringify({
  "https://api.openai.com/auth": { chatgpt_account_id: "isolated-quota-account" },
})).toString("base64url");
await vault.saveTokens({
  access_token: "isolated-fake-access-token",
  refresh_token: "isolated-fake-refresh-token",
  id_token: "header." + tokenPayload + ".signature",
  expires_in: 7200,
});
const accountId = vault.status().accounts[0].id;
await vault.selectAccount(accountId);
const originalFetch = globalThis.fetch;
let quotaRequests = 0;
globalThis.fetch = async (url, options) => {
  assert.equal(String(url), "https://chatgpt.com/backend-api/wham/usage",
    "Unexpected outbound HTTP request");
  assert.equal(options.headers.Authorization, "Bearer isolated-fake-access-token");
  quotaRequests++;
  return Response.json({ plan_type: "plus", rate_limit: {
    primary_window: { limit_window_seconds: 18000, used_percent: 37 },
  } });
};
try {
  const startedPlugin = await plugin.plugin.invoke({ api: 1, input: { port: 0 } });
  assert.equal(startedPlugin.error, null, JSON.stringify(startedPlugin.error));
  const pluginEndpoint = new URL(startedPlugin.value.endpoint);
  assert.equal(pluginEndpoint.hostname, "127.0.0.1");
  assert.equal(pluginEndpoint.pathname, "/v1/responses");
  assert.ok(Number(pluginEndpoint.port) > 0);
  const usageUrl = new URL(startedPlugin.value.endpoint);
  usageUrl.pathname = "/v1/usage";
  usageUrl.search = "?accountId=" + accountId;
  const reply = await originalFetch(usageUrl, {
    method: "GET",
    headers: { Authorization: "Bearer " + localKey },
    signal: AbortSignal.timeout(15000),
  });
  assert.equal(reply.status, 200);
  const usage = await reply.json();
  assert.equal(usage.error, null, JSON.stringify(usage.error));
  assert.equal(usage.value.fiveHour.remainingPercent, 63);
  assert.equal(quotaRequests, 1);
} finally {
  globalThis.fetch = originalFetch;
  const stoppedPlugin = await plugin.plugin.invoke({ api: 4, input: {} });
  assert.equal(stoppedPlugin.error, null, JSON.stringify(stoppedPlugin.error));
}
// Finally test the actual Host-managed extension worker, which must inherit
// HH_RUNTIME_CONFIG_PATH rather than accidentally loading packaged templates.
const { createServer } = await import("node:net");
const probe = createServer();
await new Promise((resolve, reject) =>
  probe.once("error", reject).listen(0, "127.0.0.1", resolve));
const freePort = probe.address().port;
await new Promise(resolve => probe.close(resolve));
const managed = createProcessBuffer(pathToFileURL(process.argv[12]), {
  args: [process.argv[13], "serial"],
});
try {
  const started = await managed.invoke({ api: 1, input: { port: freePort } });
  assert.equal(started.error, null, JSON.stringify(started.error));
  assert.equal(started.value.error, null, JSON.stringify(started.value.error));
  assert.ok(new URL(started.value.value.endpoint).port);
  const status = await managed.invoke({ api: 3, input: {} });
  assert.equal(status.error, null, JSON.stringify(status.error));
  assert.equal(status.value.error, null, JSON.stringify(status.value.error));
  assert.equal(status.value.value.running, true, JSON.stringify(status));
  const stopped = await managed.invoke({ api: 4, input: {} });
  assert.equal(stopped.error, null, JSON.stringify(stopped.error));
  assert.equal(stopped.value.error, null, JSON.stringify(stopped.value.error));
} finally {
  await managed.close();
}
console.log("codex-packaged-runtime-ok");
`;
// The generated file under config/ is not copied from a user account. Use a
// production runtimev2.toml template solely to verify config resolution.
const fixture = await mkdtemp(resolve(sourceRoot, "build/release-dist/.codex-smoke-"));
try {
  const stateRoot = join(fixture, "isolated-user-state");
  const databaseRoot = join(fixture, "chosen conversation database");
  const require = createRequire(join(app, "first-run.cjs"));
  const { prepareUserState } = require("./first-run.cjs");
  prepareUserState({ appRoot: app, runtimeRoot: join(stage, "resources/runtime"),
    stateRoot, databaseRoot });
  const runtimeConfig = join(stateRoot, "config/runtimev2.toml");
  const result = spawnSync(node, ["--input-type=module", "--eval", script,
    credential, helper, runtimeConfig, native, cache, gatewayModule,
    databaseRoot, join(fixture, "isolated-oauth"), pluginModule, credentialsModule,
    processBufferModule, managedWorker, manifest], {
    cwd: stage, encoding: "utf8", windowsHide: true,
    env: { ...process.env, NODE_PATH: "", HH_RUNTIME_CONFIG_PATH: runtimeConfig,
      CODEX_GATEWAY_API_KEY: "isolated-codex-test-key-0123456789abcdef",
      CODEX_GATEWAY_DATA_DIR: join(fixture, "isolated-oauth"),
      CODEX_GATEWAY_DATABASE_ROOT: "relative-stale-database" },
    timeout: 20000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /codex-packaged-runtime-ok/);
} finally {
  await rm(fixture, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
}
console.log(JSON.stringify({ ok: true, packagedCredential: true,
  nativeFromToml: true, databaseFromToml: true, gatewayStarted: true,
  pluginApiStarted: true, syntheticQuotaRead: true, managedWorkerStarted: true,
  devImportRequired: false }));
