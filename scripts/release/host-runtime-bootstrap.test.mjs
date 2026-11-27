import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
const require = createRequire(import.meta.url);
const { startReleaseBackends } = require("./rust-backends.cjs");

function fakeSupervisor(directory, { hostAddress = "http://127.0.0.1:8123/v1/host/request", holdHost = false, missingHost = false, includeVendor = false, vendorPort = 20128, vendorAddress = "http://127.0.0.1:20128" } = {}) {
  const children = [], shutdown = [];
  let hostStarted;
  const started = new Promise(resolve => { hostStarted = resolve; });
  const bin = path.join(directory, "bin"), appRoot = path.join(directory, "app");
  const profile = path.join(directory, "profile"), configRoot = path.join(appRoot, "configs");
  const extensionToken = "a".repeat(64);
  function spawnProcess(executable, args, options) {
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    const index = children.length;
    const kind = (includeVendor ? ["vendor", "root", "chat", "frontend", "host"] : ["root", "chat", "frontend", "host"])[index];
    if (kind === "host" && missingHost) throw Error("Missing packaged Rust Host executable");
    const types = { vendor: "vendor_control_ready", root: "root_control_ready", chat: "chat_control_ready", frontend:"workspace_frontend_ready", host: "host_runtime_ready" };
    const urls = { vendor: vendorAddress, root: "http://127.0.0.1:8121", chat: "http://127.0.0.1:8122/v1/models",frontend:"http://127.0.0.1:8124/chat-container.html?hh_workspace_frontend=1&embedded=1&cap="+"d".repeat(64), host: hostAddress };
    const ready = () => child.stdout.write(JSON.stringify({ type: types[kind], url: urls[kind] }) + "\n");
    const record = { executable, args, options, child, ready };
    children.push(record);
    if (kind === "vendor") child.stdin.once("data", bytes => {
      record.startup = JSON.parse(String(bytes)); ready();
    });
    child.stdin.once("finish", () => { shutdown.push(kind); child.emit("exit", 0, null); child.stdout.end(); child.stderr.end(); });
    child.kill = () => { throw Error("Unexpected forced shutdown"); };
    if (kind === "host") hostStarted();
    if (kind !== "vendor" && (kind !== "host" || !holdHost)) queueMicrotask(ready);
    return child;
  }
  return { children, shutdown, started, bin, appRoot, profile, configRoot, extensionToken,
    launch: () => startReleaseBackends({ appRoot, bin, configRoot, profile, extensionToken,
      databaseRoot: path.join(directory, "database"), workspaceRoot: path.join(directory, "workspace-data"),
      repository: path.join(directory, "repository"), spawnProcess,
      ...(includeVendor ? { vendorStateRoot: path.join(directory, "vendor"), vendorPort } : {}),
      environment: { HH_HOST_RUNTIME_TOKEN: "stale", HH_HOST_RUNTIME_URL: "stale", HH_CHAT_EXTENSION_HOST_TOKEN: "stale",
        HH_ROOT_API_TOKEN: "stale", HH_VENDOR_URL: "stale", HH_VENDOR_CONTROL_GRANT: "stale", ELECTRON_RUN_AS_NODE: "1" } }) };
}

test("missing Rust Host executable fails closed without starting a Node fallback", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "hh-release-host-missing-"));
  try {
    const fixture = fakeSupervisor(directory, { missingHost: true });
    await assert.rejects(fixture.launch(), /Missing packaged Rust Host executable/);
    assert.equal(fixture.children.length, 3);
    assert.deepEqual(fixture.shutdown, ["frontend","chat", "root"]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("installed supervisor waits for Host Runtime readiness, scopes grants, and closes Host before backends", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "hh-release-host-"));
  let launched;
  try {
    const fixture = fakeSupervisor(directory, { holdHost: true });
    let settled = false;
    const starting = fixture.launch().then(value => { settled = true; return value; });
    await fixture.started;
    assert.equal(settled, false);
    const [root, chat, frontend, host] = fixture.children;
    assert.equal(root.args[root.args.indexOf("--database-root") + 1], path.join(directory, "database"));
    assert.equal(root.args[root.args.indexOf("--catalog-db") + 1], path.join(directory, "database", "catalog.sqlite"));
    assert.ok(!chat.args.includes("--database-root"));
    assert.equal(chat.options.env.HH_CHAT_WORKSPACE_ROOT, path.join(directory, "workspace-data"));
    assert.equal(root.options.env.HH_CHAT_WORKSPACE_ROOT, undefined);
    assert.equal(host.executable, path.join(fixture.appRoot, "bin/hh-host-runtime.exe"));
    assert.deepEqual(host.args, ["--root", fixture.appRoot, "--node", path.join(fixture.bin, "node/node.exe"),
      "--chat-model-url", "http://127.0.0.1:8122/v1/models", "--runtime-config", path.join(fixture.configRoot, "runtimev2.toml"),
      "--profile", fixture.profile]);
    assert.equal(root.options.env.HH_CHAT_EXTENSION_HOST_TOKEN, undefined);
    assert.equal(root.options.env.HH_HOST_RUNTIME_TOKEN, undefined);
    assert.equal(chat.options.env.HH_HOST_RUNTIME_TOKEN, undefined);
    assert.equal(chat.options.env.HH_CHAT_EXTENSION_HOST_TOKEN, fixture.extensionToken);
    assert.equal(host.options.env.HH_ROOT_API_TOKEN, undefined);
    assert.equal(host.options.env.HH_HOST_RUNTIME_URL, undefined);
    assert.equal(host.options.env.HH_VENDOR_CHAT_ORIGIN,undefined);
    assert.equal(host.options.env.HH_VENDOR_FRONTEND_ORIGIN,"http://127.0.0.1:8124");
    assert.equal(host.options.env.HH_VENDOR_FRONTEND_GRANT,undefined);
    for(const key of ["HH_CODEX_FRONTEND_GRANT","HH_ANTIGRAVITY_FRONTEND_GRANT"]){
      assert.match(host.options.env[key],/^[a-f0-9]{64}$/);
      assert.equal(host.options.env[key],frontend.options.env[key]);
      assert.equal(root.options.env[key],undefined);
      assert.equal(chat.options.env[key],undefined);
    }
    assert.notEqual(host.options.env.HH_CODEX_FRONTEND_GRANT,host.options.env.HH_ANTIGRAVITY_FRONTEND_GRANT);
    assert.equal(host.options.env.HH_WORKSPACE_FRONTEND_CONTROL_TOKEN,undefined);
    assert.equal(host.options.env.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(host.options.env.HH_CHAT_EXTENSION_HOST_TOKEN, fixture.extensionToken);
    assert.match(host.options.env.HH_HOST_RUNTIME_TOKEN, /^[0-9a-f]{64}$/);
    assert.notEqual(host.options.env.HH_HOST_RUNTIME_TOKEN, fixture.extensionToken);
    host.child.stdout.write('{"type":"unrelated","url":"http://127.0.0.1:8123/v1/host/request"}\n');
    await Promise.resolve();
    assert.equal(settled, false);
    host.ready();
    launched = await starting;
    assert.equal(launched.hostRuntimeUrl, "http://127.0.0.1:8123/v1/host/request");
    assert.equal(launched.hostRuntimeToken, host.options.env.HH_HOST_RUNTIME_TOKEN);
    await Promise.all([launched.close(), launched.close()]);
    assert.deepEqual(fixture.shutdown, ["host","frontend", "chat", "root"]);
  } finally { await launched?.close(); await rm(directory, { recursive: true, force: true }); }
});

test("installed Vendor is ready before Root and its grant reaches only Host Runtime", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "hh-release-vendor-"));
  let launched;
  try {
    const fixture = fakeSupervisor(directory, { includeVendor: true });
    launched = await fixture.launch();
    const [vendor, root, chat, frontend, host] = fixture.children;
    assert.equal(vendor.executable, path.join(fixture.appRoot, "bin/hh-vendor-backend.exe"));
    assert.equal(launched.vendorUrl, "http://127.0.0.1:20128");
    assert.match(vendor.startup.control_grant, /^[0-9a-f]{64}$/);
    assert.equal(vendor.options.env.HH_VENDOR_CONTROL_GRANT, undefined);
    for (const child of [root, chat,frontend]) {
      assert.equal(child.options.env.HH_VENDOR_CONTROL_GRANT, undefined);
      assert.equal(child.options.env.HH_VENDOR_URL, undefined);
    }
    assert.equal(host.options.env.HH_VENDOR_CONTROL_GRANT, vendor.startup.control_grant);
    assert.equal(host.options.env.HH_VENDOR_URL, launched.vendorUrl);
    assert.notEqual(host.options.env.HH_HOST_RUNTIME_TOKEN, vendor.startup.control_grant);
    const config = await readFile(path.join(directory, "vendor/vendor.toml"), "utf8");
    assert.match(config, /listen = "127\.0\.0\.1:20128"/);
    assert.match(config, /database_path = "vendor\.sqlite"/);
    await launched.close();
    assert.deepEqual(fixture.shutdown, ["host","frontend", "chat", "root", "vendor"]);
  } finally { await launched?.close(); await rm(directory, { recursive: true, force: true }); }
});

test("isolated Vendor smoke binds port zero and propagates only the observed loopback endpoint", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "hh-release-vendor-smoke-"));
  let launched;
  try {
    const fixture = fakeSupervisor(directory, { includeVendor: true, vendorPort: 0,
      vendorAddress: "http://127.0.0.1:54321" });
    launched = await fixture.launch();
    assert.equal(launched.vendorUrl, "http://127.0.0.1:54321");
    assert.equal(fixture.children.at(-1).options.env.HH_VENDOR_URL, launched.vendorUrl);
    assert.match(await readFile(path.join(directory, "vendor/vendor.toml"), "utf8"), /listen = "127\.0\.0\.1:0"/);
    await launched.close();
  } finally { await launched?.close(); await rm(directory, { recursive: true, force: true }); }
});

test("invalid runtime readiness fails closed and releases all supervised children", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "hh-release-host-invalid-"));
  try {
    const fixture = fakeSupervisor(directory, { hostAddress: "http://127.0.0.1:99999/v1/host/request" });
    await assert.rejects(fixture.launch(), /Invalid host_runtime_ready address/);
    assert.deepEqual(fixture.shutdown, ["host","frontend", "chat", "root"]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("bootstrap grants trusted Desktop access only after supervisor readiness and never forwards the extension grant", async () => {
  const source = await readFile(new URL("./bootstrap.cjs", import.meta.url), "utf8");
  const appRoot = path.resolve("fixture-app"), state = path.resolve("fixture-state");
  const bin = path.join(state, "bin"), app = new EventEmitter();
  let releaseStartup, startup, desktopEnv, completeDesktop, closed = 0, quit = 0;
  const pending = new Promise(resolve => { releaseStartup = resolve; });
  const desktop = new Promise(resolve => { completeDesktop = resolve; });
  app.quit = () => { quit++; }; app.exit = code => { throw Error(`Unexpected exit ${code}`); };
  const process = { platform: "win32", argv: ["electron", "bootstrap", "--chat-model-url", "stale"],
    env: { LOCALAPPDATA: state, HH_CLI_JOB_BOUND: "1", HH_CHAT_EXTENSION_HOST_TOKEN: "stale", HH_HOST_RUNTIME_TOKEN: "stale", HH_HOST_RUNTIME_URL: "stale" } };
  const modules = {
    "node:path": path, electron: { app }, "node:child_process": { spawn: () => { throw Error("Unexpected spawn"); } },
    "node:crypto": { randomBytes: () => Buffer.alloc(32, 7) },
    "node:fs": { existsSync: () => false, readFileSync: () => "fixture" },
    "smol-toml": { parse: () => ({ storage: { conversation_db_directory: state, workspace_db_directory: path.join(state, "selected workspace DB") } }) },
    "./first-run.cjs": { prepareUserState: () => ({ bin, args: [] }) },
    "./rust-backends.cjs": { startReleaseBackends: options => { startup = options; return pending; } },
  };
  runInNewContext(source, { __dirname: appRoot, process, console,
    require: name => {
      if (name === "./host/desktop/dist/main.cjs") { desktopEnv = { ...process.env }; completeDesktop(); return; }
      assert.ok(name in modules, name); return modules[name];
    } });
  assert.equal(desktopEnv, undefined);
  assert.equal(process.env.HH_CHAT_EXTENSION_HOST_TOKEN, undefined);
  assert.equal(startup.profile, path.join(state, "Homegrowh Harness", "profile"));
  assert.equal(startup.databaseRoot, state);
  assert.equal(startup.workspaceRoot, path.join(state, "selected workspace DB"));
  assert.equal(startup.extensionToken, "07".repeat(32));
  assert.equal(startup.vendorStateRoot, path.join(state, "Homegrowh Harness", "data", "vendor-backend"));
  releaseStartup({ chatModelUrl: "http://127.0.0.1:8122/v1/models", hostRuntimeUrl: "http://127.0.0.1:8123/v1/host/request",
    hostRuntimeToken: "b".repeat(64), close: async () => { closed++; }, exited: new Promise(() => {}) });
  await desktop;
  assert.equal(desktopEnv.HH_CHAT_EXTENSION_HOST_TOKEN, undefined);
  assert.equal(desktopEnv.HH_HOST_RUNTIME_TOKEN, "b".repeat(64));
  assert.equal(desktopEnv.HH_HOST_RUNTIME_URL, "http://127.0.0.1:8123/v1/host/request");
  assert.equal(process.env.HH_HOST_RUNTIME_TOKEN, undefined);
  assert.equal(process.env.HH_HOST_RUNTIME_URL, undefined);
  assert.equal(process.argv[process.argv.indexOf("--chat-model-url") + 1], "http://127.0.0.1:8122/v1/models");
  assert.ok(process.argv.includes("--workspace-frontend"));
  let prevented = false;
  app.emit("will-quit", { preventDefault() { prevented = true; } });
  await Promise.resolve();
  assert.equal(prevented, true); assert.equal(closed, 1); assert.equal(quit, 1);
});
