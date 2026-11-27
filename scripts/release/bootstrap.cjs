"use strict";
// Distribution-only Electron entrypoint; supervise Rust backends and Host Runtime.
const path = require("node:path");
const { app } = require("electron");
const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { prepareUserState } = require("./first-run.cjs");
const { startReleaseBackends } = require("./rust-backends.cjs");

const appRoot = __dirname;
const fs = require("node:fs");
const locator = path.join(appRoot, "installed-runtime.json");
let runtimeRoot = path.resolve(appRoot, "../runtime");
if (fs.existsSync(locator)) {
  const installed = JSON.parse(fs.readFileSync(locator, "utf8"));
  if (installed.version !== 1 || typeof installed.runtimeRoot !== "string" || !path.isAbsolute(installed.runtimeRoot))
    throw new Error("Invalid installed runtime locator");
  runtimeRoot = installed.runtimeRoot;
}
const stateRoot = path.join(process.env.LOCALAPPDATA || app.getPath("userData"), "Homegrowh Harness");
async function main() {
  const configRoot = path.join(appRoot, "configs");
  const { bin, args } = prepareUserState({ appRoot, runtimeRoot, stateRoot,
    runtimeTemplateRoot: path.resolve(appRoot, "../runtime"), configRoot });
  process.env.HH_EXECUTABLE_DIR = bin;
  // Never forward inherited grants even during the initial Job Owner relaunch.
  delete process.env.HH_CHAT_EXTENSION_HOST_TOKEN;
  delete process.env.HH_HOST_RUNTIME_URL;
  delete process.env.HH_HOST_RUNTIME_TOKEN;
  delete process.env.HH_VENDOR_URL;
  delete process.env.HH_VENDOR_CONTROL_GRANT;
  delete process.env.HH_WORKSPACE_FRONTEND_URL;
  delete process.env.HH_WORKSPACE_FRONTEND_CONTROL_TOKEN;
  delete process.env.HH_WORKSPACE_FRONTEND_NODE;
  // Bind the launcher before either backend starts, so the native Job owns
  // the complete installed process tree even from an Explorer shortcut.
  if (process.platform === "win32" && process.env.HH_CLI_JOB_BOUND !== "1") {
    const log = fs.openSync(path.join(stateRoot, "profile", "desktop-launch-errors.log"), "a");
    let child;
    try {
      child = spawn(path.join(bin, "job_owner_host.exe"), ["--", process.execPath, ...process.argv.slice(1)],
        { cwd: appRoot, env: process.env, windowsHide: true, detached: true, stdio: ["ignore", "ignore", log] });
    } finally { fs.closeSync(log); }
    child.once("error", cause => { console.error(cause); app.exit(1); });
    child.once("spawn", () => { child.unref(); app.exit(0); });
    return;
  }
  const { parse } = require("smol-toml");
  const databaseRoot = parse(fs.readFileSync(path.join(configRoot, "conversation.toml"), "utf8"))
    .storage.conversation_db_directory;
  if (typeof databaseRoot !== "string" || !path.isAbsolute(databaseRoot))
    throw Error("Invalid installed conversation database locator");
  const extensionToken = randomBytes(32).toString("hex");
  const workspaceRoot = parse(fs.readFileSync(path.join(configRoot, "chat-workspace.toml"), "utf8"))
    .storage.workspace_db_directory;
  if (typeof workspaceRoot !== "string" || !path.isAbsolute(workspaceRoot))
    throw Error("Invalid installed Workspace Backend database locator");
  // The installed bootstrap is the grant issuer. Discard stale inherited grants
  // before any child is launched; only the private Desktop entry receives Host control.
  const backends = await startReleaseBackends({ appRoot, bin, configRoot, databaseRoot,
    workspaceRoot, repository: path.join(stateRoot, "workspace"), extensionToken,
    profile: path.join(stateRoot, "profile"), vendorStateRoot: path.join(stateRoot, "data", "vendor-backend"),
    vendorPort: process.env.HH_RELEASE_SMOKE_EPHEMERAL_VENDOR === "1" ? 0 : 20128 });
  // Match the installed state paths and supervised endpoint in both owners.
  // Replacing any stale flag prevents Desktop from connecting elsewhere.
  for (const [key, value] of [["--profile", path.join(stateRoot, "profile")],
    ["--runtime-config", path.join(configRoot, "runtimev2.toml")],
    ["--chat-model-url", backends.chatModelUrl]]) {
    for (let index; (index = process.argv.indexOf(key, 2)) >= 0;)
      process.argv.splice(index, 2);
    process.argv.push(key, value);
  }
  for (let i = 0; i < args.length; i += 2) {
    if (!process.argv.includes(args[i])) process.argv.push(args[i], args[i + 1]);
  }
  if (!process.argv.includes("--workspace-frontend")) process.argv.push("--workspace-frontend");
  let closing = false;
  let closed = false;
  app.on("will-quit", event => {
    if (closed) return;
    event.preventDefault();
    if (closing) return;
    closing = true;
    void backends.close().finally(() => { closed = true; app.quit(); });
  });
  void backends.exited.then(() => {
    if (!closing) app.quit();
  });
  try {
    if (backends.vendorUrl) process.env.HH_VENDOR_URL = backends.vendorUrl;
    process.env.HH_HOST_RUNTIME_URL = backends.hostRuntimeUrl;
    process.env.HH_HOST_RUNTIME_TOKEN = backends.hostRuntimeToken;
    if(backends.frontendUrl&&backends.frontendToken){
      process.env.HH_WORKSPACE_FRONTEND_URL=backends.frontendUrl;
      process.env.HH_WORKSPACE_FRONTEND_CONTROL_TOKEN=backends.frontendToken;
    }
    require("./host/desktop/dist/main.cjs");
  }
  catch (cause) { await backends.close(); throw cause; }
  finally {
    delete process.env.HH_HOST_RUNTIME_URL;
    delete process.env.HH_HOST_RUNTIME_TOKEN;
    delete process.env.HH_WORKSPACE_FRONTEND_URL;
    delete process.env.HH_WORKSPACE_FRONTEND_CONTROL_TOKEN;
    delete process.env.HH_VENDOR_URL;
  }
}
void main().catch(cause => { console.error(cause); app.exit(1); });
