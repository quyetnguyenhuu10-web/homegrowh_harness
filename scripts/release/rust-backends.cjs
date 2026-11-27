"use strict";
const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { createInterface } = require("node:readline");
const path = require("node:path");
const { mkdirSync, writeFileSync } = require("node:fs");

// Distribution supervisor owns the backends and optional installed Host Runtime. Readiness is a
// protocol record from each executable; a port probe is never readiness.
async function startReleaseBackends({ appRoot, bin, configRoot, databaseRoot,
  workspaceRoot, repository, extensionToken, profile, vendorStateRoot, vendorPort = 20128, environment = process.env,
  spawnProcess = spawn }) {
  if (profile !== undefined && (!path.isAbsolute(profile) || !/^[0-9a-f]{64}$/.test(extensionToken ?? "")))
    throw Error("Installed Host Runtime requires an absolute profile and extension grant");
  const inherited = Object.fromEntries(Object.entries(environment).filter(([key]) =>
    !key.startsWith("HH_ROOT_") && !key.startsWith("HH_CHAT_") &&
    !key.startsWith("HH_HOST_RUNTIME_") && !key.startsWith("HH_VENDOR_") &&
    !key.startsWith("HH_WORKSPACE_FRONTEND_") && !["HH_CODEX_FRONTEND_GRANT","HH_ANTIGRAVITY_FRONTEND_GRANT"].includes(key) &&
    key !== "HH_RUNTIME_CONFIG_PATH" && key !== "ELECTRON_RUN_AS_NODE" && key !== "HH_RELEASE_SMOKE_EPHEMERAL_VENDOR"));
  const token = randomBytes(32).toString("hex");
  const runtime = path.join(configRoot, "runtimev2.toml");
  const rootInstallation = path.join(appRoot, "session-backend");
  const children = [];
  function start(executable, args, env, cwd, type, validate) {
    const child = spawnProcess(executable, args, { cwd, env, windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"] });
    let errors = "";
    let result;
    const exited = new Promise(done => {
      child.once("error", cause => { result = { error: cause.message }; done(result); });
      child.once("exit", (code, signal) => { result = { code, signal }; done(result); });
    });
    const state = { child, exited, get result() { return result; } };
    children.push(state);
    child.stdin.on("error", () => {});
    child.stderr.on("data", data => { errors = (errors + String(data)).slice(-16000); });
    const output = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const ready = new Promise((done, fail) => {
      let settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true; clearTimeout(deadline);
        if (error) fail(error); else done(value);
      };
      const deadline = setTimeout(() => finish(Error(type + " startup deadline: " + errors)), 45000);
      output.on("line", line => {
        let frame;
        try { frame = JSON.parse(line); } catch { return; }
        if (frame?.type !== type) return;
        if (typeof frame.url !== "string" || !validate(frame.url))
          finish(Error("Invalid " + type + " address"));
        else finish(null, frame.url);
      });
      void exited.then(status => finish(Error(type + " exited: " + JSON.stringify(status) + ": " + errors)));
    });
    return { state, ready };
  }
  let closing;
  function close() {
    return closing ??= (async () => {
      for (const state of [...children].reverse()) {
        if (state.result) continue;
        state.child.stdin.end();
        const timer = setTimeout(() => {
          if (!state.result) state.child.kill();
        }, 8000);
        try { await state.exited; } finally { clearTimeout(timer); }
      }
    })();
  }
  try {
    mkdirSync(databaseRoot, { recursive: true });
    let vendorUrl, vendorControlGrant;
    if (vendorStateRoot !== undefined) {
      if (!path.isAbsolute(vendorStateRoot)) throw Error("Vendor state root must be absolute");
      if (![0, 20128].includes(vendorPort)) throw Error("Invalid release Vendor port");
      mkdirSync(vendorStateRoot, { recursive: true });
      const vendorConfig = path.join(vendorStateRoot, "vendor.toml");
      // Production retains the canonical loopback port. An isolated release
      // smoke may bind port zero and consume the actual ready receipt.
      try {
        writeFileSync(vendorConfig, '[server]\nlisten = "127.0.0.1:' + vendorPort + '"\n[storage]\ndatabase_path = "vendor.sqlite"\ncache_key_path = "cache.key"\n[codex]\ntransport = "http_sse"\n[antigravity]\nenabled = true\n', { flag: "wx" });
      } catch (error) { if (error.code !== "EEXIST") throw error; }
      vendorControlGrant = randomBytes(32).toString("hex");
      const vendor = start(path.join(appRoot, "bin/hh-vendor-backend.exe"),
        ["--config", vendorConfig, "--supervised"], inherited, appRoot,
        "vendor_control_ready", url => {
          if (vendorPort !== 0) return url === "http://127.0.0.1:20128";
          const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(url);
          return !!match && Number(match[1]) <= 65535;
        });
      vendor.state.child.stdin.write(JSON.stringify({ control_grant: vendorControlGrant }) + "\n");
      vendorUrl = await vendor.ready;
    }
    const root = start(path.join(rootInstallation, "bin/hh-root-transport-g4.exe"),
      ["--installation", rootInstallation, "--host", "127.0.0.1", "--port", "0",
        "--supervised", "true", "--runtime-config", runtime,
        "--protocol-registry", path.join(rootInstallation, "configs/model_protocol.json"),
        "--database-root", databaseRoot, "--catalog-db", path.join(databaseRoot, "catalog.sqlite")],
      { ...inherited, HH_ROOT_API_TOKEN: token }, rootInstallation, "root_control_ready",
      url => /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(url));
    const origin = await root.ready;
    const chat = start(path.join(appRoot, "bin/hh-chat-backend.exe"), ["--root-url", origin],
      { ...inherited, HH_ROOT_API_TOKEN: token, HH_CHAT_APP_ROOT: appRoot,
        HH_CHAT_RUNTIME_PATH: runtime, HH_CHAT_NATIVE_EXECUTABLE: path.join(bin, "homegrowth_harness.exe"),
        HH_CHAT_WORKSPACE_ROOT: workspaceRoot, HH_CHAT_INITIAL_REPOSITORY: repository,
        HH_CHAT_MCP_CONFIG_PATH: path.join(configRoot, "mcp.toml"),
        HH_CHAT_RENDERER_ASSETS: path.join(appRoot, "plugins/chat-workspace/dist/desktop"),
        HH_CHAT_HTTP_PORT: "0", ...(extensionToken ? { HH_CHAT_EXTENSION_HOST_TOKEN: extensionToken } : {}) },
      appRoot, "chat_control_ready",
      url => /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/v1\/models$/.test(url));
    const chatModelUrl = await Promise.race([chat.ready, root.state.exited.then(() => {
      throw Error("Session backend exited before workspace backend readiness");
    })]);
    let hostRuntimeUrl, hostRuntimeToken, frontendUrl, frontendToken;
    if (profile !== undefined) {
      hostRuntimeToken = randomBytes(32).toString("hex");
      frontendToken = randomBytes(32).toString("hex");
      const vendorGrants={HH_CODEX_FRONTEND_GRANT:randomBytes(32).toString("hex"),HH_ANTIGRAVITY_FRONTEND_GRANT:randomBytes(32).toString("hex")};
      const frontend=start(path.join(bin,"node/node.exe"),[
        path.join(appRoot,"workspace-frontend/server.mjs"),"--workspace-url",new URL("/chat/index.html",chatModelUrl).href,
        "--assets",path.join(appRoot,"workspace-frontend/dist"),"--control-token",frontendToken,"--supervised","--service-ready"
      ],{...inherited,...vendorGrants},appRoot,"workspace_frontend_ready",value=>{
        try{const url=new URL(value);return url.protocol==="http:"&&url.hostname==="127.0.0.1"&&!!url.port&&url.pathname==="/chat-container.html"&&!!url.searchParams.get("cap")}catch{return false}
      });
      frontendUrl=await frontend.ready;
      const host = start(path.join(appRoot, "bin/hh-host-runtime.exe"),
        ["--root", appRoot, "--node", path.join(bin, "node/node.exe"),
          "--chat-model-url", chatModelUrl,
          "--runtime-config", runtime, "--profile", profile],
        { ...inherited, HH_EXECUTABLE_DIR: bin, HH_HOST_RUNTIME_TOKEN: hostRuntimeToken,
          HH_CHAT_EXTENSION_HOST_TOKEN: extensionToken,
          ...vendorGrants,HH_VENDOR_FRONTEND_ORIGIN:new URL(frontendUrl).origin,
          ...(vendorUrl ? { HH_VENDOR_URL: vendorUrl, HH_VENDOR_CONTROL_GRANT: vendorControlGrant } : {}) }, appRoot, "host_runtime_ready",
        url => {
          const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/v1\/host\/request$/.exec(url);
          return !!match && Number(match[1]) <= 65535;
        });
      hostRuntimeUrl = await Promise.race([host.ready,
        root.state.exited.then(() => { throw Error("Session backend exited before Host Runtime readiness"); }),
        chat.state.exited.then(() => { throw Error("Workspace backend exited before Host Runtime readiness"); })]);
    }
    return { chatModelUrl, hostRuntimeUrl, hostRuntimeToken, vendorUrl, frontendUrl, frontendToken, close,
      exited: Promise.race(children.map(state => state.exited)) };
  } catch (cause) {
    await close();
    throw cause;
  }
}
module.exports = { startReleaseBackends };
