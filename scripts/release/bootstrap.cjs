"use strict";
// Distribution-only Electron main entrypoint. Native C++ and TypeScript cores
// remain untouched. resources/app is intentionally unpacked (no ASAR).
const path = require("node:path");
const { app } = require("electron");
const { prepareUserState } = require("./first-run.cjs");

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
const { bin, args } = prepareUserState({ appRoot, runtimeRoot, stateRoot,
  runtimeTemplateRoot: path.resolve(appRoot, "../runtime"),
  configRoot: path.join(appRoot, "configs") });
process.env.HH_EXECUTABLE_DIR = bin;
for (let i = 0; i < args.length; i += 2) {
  if (!process.argv.includes(args[i])) process.argv.push(args[i], args[i + 1]);
}
module.exports = require("./host/desktop/dist/main.cjs");
