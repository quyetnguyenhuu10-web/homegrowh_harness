"use strict";
const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { createInterface } = require("node:readline");
const path = require("node:path");
const { mkdirSync } = require("node:fs");

// Distribution supervisor owns exactly these two children. Readiness is a
// protocol record from each executable; a port probe is never readiness.
async function startReleaseBackends({ appRoot, bin, configRoot, databaseRoot,
  workspaceRoot, repository, extensionToken, environment = process.env }) {
  const inherited = Object.fromEntries(Object.entries(environment).filter(([key]) =>
    !key.startsWith("HH_ROOT_") && !key.startsWith("HH_CHAT_") &&
    key !== "HH_RUNTIME_CONFIG_PATH" && key !== "ELECTRON_RUN_AS_NODE"));
  const token = randomBytes(32).toString("hex");
  const runtime = path.join(configRoot, "runtimev2.toml");
  const rootInstallation = path.join(appRoot, "session-backend");
  const children = [];
  function start(executable, args, env, cwd, type, validate) {
    const child = spawn(executable, args, { cwd, env, windowsHide: true,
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
  async function close() {
    for (const state of [...children].reverse()) {
      if (state.result) continue;
      state.child.stdin.end();
      const timer = setTimeout(() => {
        if (!state.result) state.child.kill();
      }, 8000);
      try { await state.exited; } finally { clearTimeout(timer); }
    }
  }
  try {
    mkdirSync(databaseRoot, { recursive: true });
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
    return { chatModelUrl, close, exited: Promise.race(children.map(state => state.exited)) };
  } catch (cause) {
    await close();
    throw cause;
  }
}
module.exports = { startReleaseBackends };
