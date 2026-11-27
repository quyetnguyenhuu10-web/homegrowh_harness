"use strict";
// Setup owns runtime deployment, including updates. Never execute from a
// user-selected application/project directory that a Session may make writable.
const fs = require("node:fs");
const path = require("node:path");
const { prepareUserState } = require("./first-run.cjs");

function installConfiguration({ appRoot, runtimeRoot, stateRoot, databaseRoot, workspaceDatabaseRoot }) {
  const installedRuntime = path.join(stateRoot, "runtime");
  // Only the runtime payload goes to LOCALAPPDATA. Source, application,
  // templates and generated configs stay at the user-selected installation.
  fs.mkdirSync(installedRuntime, { recursive: true });
  fs.cpSync(path.join(runtimeRoot, "bin"), path.join(installedRuntime, "bin"),
    { recursive: true, force: true });
  const result = prepareUserState({ appRoot, runtimeRoot: installedRuntime, stateRoot, databaseRoot, workspaceDatabaseRoot,
    runtimeTemplateRoot: runtimeRoot, configRoot: path.join(appRoot, "configs") });
  // Portable builds have no locator and keep using their bundled runtime.
  fs.writeFileSync(path.join(appRoot, "installed-runtime.json"),
    JSON.stringify({ version: 1, runtimeRoot: installedRuntime }) + "\n", "utf8");
  return result;
}

if (require.main === module) {
  const [appRoot, runtimeRoot, stateRoot, databaseRoot, workspaceDatabaseRoot] = process.argv.slice(2);
  if (!appRoot || !runtimeRoot || !stateRoot) {
    process.stderr.write("Usage: install-config.cjs app runtime state [session-database] [workspace-database]\n");
    process.exitCode = 2;
  } else {
    installConfiguration({ appRoot, runtimeRoot, stateRoot, databaseRoot, workspaceDatabaseRoot });
  }
}
module.exports = { installConfiguration };
