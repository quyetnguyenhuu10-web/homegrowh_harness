"use strict";
// Distribution-only Electron main entrypoint. Native C++ and TypeScript cores
// remain untouched. resources/app is intentionally unpacked (no ASAR).
const path = require("node:path");
const { app } = require("electron");
const { prepareUserState } = require("./first-run.cjs");

const appRoot = __dirname;
const runtimeRoot = path.resolve(appRoot, "../runtime");
const stateRoot = path.join(process.env.LOCALAPPDATA || app.getPath("userData"), "Homegrowh Harness");
const { bin, args } = prepareUserState({ appRoot, runtimeRoot, stateRoot });
process.env.HH_EXECUTABLE_DIR = bin;
process.env.HH_DESKTOP_BUN = path.join(bin, "bun.exe");
for (let i = 0; i < args.length; i += 2) {
  if (!process.argv.includes(args[i])) process.argv.push(args[i], args[i + 1]);
}
module.exports = require("./host/desktop/dist/main.cjs");
