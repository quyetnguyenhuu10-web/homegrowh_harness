"use strict";
// Distribution-only Electron entrypoint; supervise the two Rust backends.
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
  const workspaceRoot = path.join(stateRoot, "data", "chat-workspace");
  const backends = await startReleaseBackends({ appRoot, bin, configRoot, databaseRoot,
    workspaceRoot, repository: path.join(stateRoot, "workspace"), extensionToken });
  process.env.HH_CHAT_EXTENSION_HOST_TOKEN = extensionToken;
  for (let i = 0; i < args.length; i += 2) {
    if (!process.argv.includes(args[i])) process.argv.push(args[i], args[i + 1]);
  }
  process.argv.push("--chat-model-url", backends.chatModelUrl);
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
  try { require("./host/desktop/dist/main.cjs"); }
  catch (cause) { await backends.close(); throw cause; }
}
void main().catch(cause => { console.error(cause); app.exit(1); });
