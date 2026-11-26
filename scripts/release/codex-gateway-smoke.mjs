import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { join, resolve, relative, sep, isAbsolute } from "node:path";
import { sourceRoot } from "./audit.mjs";
import { openExecutionSmoke } from "./execution-worker-smoke.mjs";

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
const helper = join(app, "plugins/codex_gateway/dist/backend/native-credential.mjs");
const gatewayModule = join(app, "plugins/codex_gateway/dist/backend/gateway.mjs");
const pluginModule = join(app, "plugins/codex_gateway/dist/backend/plugin.public.mjs");
const worker = join(app, "host/runtime/runtime/execution_worker.mjs");
const manifest = join(app, "plugins/codex_gateway/plugin.json");
for (const file of [node, native, helper, gatewayModule, pluginModule, worker, manifest])
  assert.ok(existsSync(file), `Missing packaged artifact ${file}`);
assert.equal(existsSync(join(app, "scripts/runtime-install.mjs")), false);

// The account extension no longer owns inference. Test the shipped credential
// locator and quota HTTP adapter with an injected upstream, never OAuth storage
// or a real provider. The Rust vendor backend has its own inference tests.
const script = `
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import assert from "node:assert/strict";
const runtime = await import(pathToFileURL(process.argv[1]));
const gateway = await import(pathToFileURL(process.argv[4]));
const plugin = await import(pathToFileURL(process.argv[5]));
assert.equal(typeof plugin.ensureLocalCredential, "function");
const selected = runtime.readCredentialCommand(process.argv[2]);
assert.equal(selected.executable, resolve(process.argv[3]));
assert.deepEqual(selected.args, ["--", "credential"]);
assert.equal(resolve(gateway.codexCacheDatabaseRoot()), resolve(process.argv[6]));
let quotaRequests = 0;
const usage = await plugin.fetchCodexUsage({
  access: { token: "isolated-fake-access-token", accountId: "isolated-quota-account" },
  fetchImpl: async (url, options) => {
    assert.equal(String(url), "https://chatgpt.com/backend-api/wham/usage");
    assert.equal(options.headers.Authorization, "Bearer isolated-fake-access-token");
    assert.equal(options.headers["ChatGPT-Account-Id"], "isolated-quota-account");
    quotaRequests++;
    return Response.json({ plan_type: "plus", rate_limit: {
      primary_window: { limit_window_seconds: 18000, used_percent: 37 },
    } });
  },
});
assert.equal(usage.fiveHour.remainingPercent, 63);
assert.equal(quotaRequests, 1);
console.log("codex-packaged-runtime-ok");
`;
const fixture = await mkdtemp(resolve(sourceRoot, "build/release-dist/.codex-smoke-"));
let adapter;
try {
  const stateRoot = join(fixture, "isolated-user-state");
  const databaseRoot = join(fixture, "chosen conversation database");
  const require = createRequire(join(app, "first-run.cjs"));
  const { prepareUserState } = require("./first-run.cjs");
  prepareUserState({ appRoot: app, runtimeRoot: join(stage, "resources/runtime"),
    stateRoot, databaseRoot });
  const runtimeConfig = join(stateRoot, "config/runtimev2.toml");
  const environment = { ...process.env, NODE_PATH: "", HH_RUNTIME_CONFIG_PATH: runtimeConfig,
    CODEX_GATEWAY_DATA_DIR: join(fixture, "isolated-oauth"),
    CODEX_GATEWAY_DATABASE_ROOT: "relative-stale-database" };
  // No live account key or vendor grant enters this smoke process.
  for (const name of Object.keys(environment))
    if (/^(HH_(?:VENDOR|HOST_RUNTIME|CHAT_EXTENSION)|CODEX_GATEWAY_API_KEY)/.test(name)) delete environment[name];
  const result = spawnSync(node, ["--input-type=module", "--eval", script,
    helper, runtimeConfig, native, gatewayModule, pluginModule, databaseRoot], {
    cwd: stage, encoding: "utf8", windowsHide: true, env: environment, timeout: 20000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /codex-packaged-runtime-ok/);
  adapter = await openExecutionSmoke({ executable: node, worker, manifest, cwd: app, environment });
  assert.equal(adapter.manifest.id, "codex-gateway");
  const described = await adapter.invoke("describe");
  assert.equal(described.error, null, JSON.stringify(described.error));
  assert.equal(described.value.pluginId, "codex-gateway");
} finally {
  await adapter?.close();
  await rm(fixture, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 });
}
console.log(JSON.stringify({ ok: true, nativeFromToml: true, databaseFromToml: true,
  syntheticQuotaRead: true, executionWorkerStarted: true, descriptorRead: true,
  realAccountUsed: false, inferenceStarted: false }));
