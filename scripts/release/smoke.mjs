import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { parse } from "smol-toml";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { resolve, join, relative, isAbsolute, sep } from "node:path";
import { sourceRoot } from "./audit.mjs";
import { verifyNativeSessionRuntime } from "./native-protocol-smoke.mjs";
import { extensionBuildDirectories } from "../extension-build-inputs.mjs";

/** Launches ONLY the staged Electron binary using isolated first-run data.
 * It never changes developer configs/DBs or attaches to an existing desktop.
 * A successful boot is a preview smoke, not a Windows clean-VM acceptance test.
 */
const flag = process.argv.indexOf("--name");
const name = flag < 0 ? "win-x64-portable" : process.argv[flag + 1];
if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) throw new Error("Invalid stage name");
const directoryFlag = process.argv.indexOf("--directory");
const stage = directoryFlag < 0 ? resolve(sourceRoot, "build/release-dist", name) : resolve(process.argv[directoryFlag + 1]);
const offset = relative(resolve(sourceRoot, "build/release-dist"), stage);
if (!offset || offset === ".." || offset.startsWith(`..${sep}`) || isAbsolute(offset))
  throw new Error("Smoke target must be an isolated build/release-dist stage or test installation");
const app = join(stage, "Homegrowh Harness.exe");
// Unique run identity: old files/locks cannot be mistaken for this run's data.
const isolatedLocal = resolve(sourceRoot, `build/release-dist/.smoke-${randomUUID()}`);
if (!existsSync(app)) throw new Error(`No staged app: ${app}`);
// Portable first-run initializes repo-local config. Snapshot those files and
// restore the pristine staged template after the smoke so the Setup never
// packages temporary smoke database paths or model settings.
const configRoot = join(stage, "resources", "app", "configs");
const configFiles = ["conversation.toml", "chat-workspace.toml", "settings.toml", "runtimev2.toml", "COMPACTION.md"];
const configSnapshot = configFiles.map(filename => {
  const path = join(configRoot, filename);
  return [path, existsSync(path) ? readFileSync(path) : null];
});
const nativeHandshake = await verifyNativeSessionRuntime(
  join(stage, "resources", "runtime", "bin", "homegrowth_harness.exe"));
await mkdir(isolatedLocal, { recursive: true });
const stdout = [], stderr = [];
const child = spawn(app, ["--hidden"], {
  cwd: stage, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  // The installed launcher normally delegates to job_owner_host and exits
  // with code 0; that is a successful handoff, not an app boot. For this
  // isolated smoke test, own the launched process tree ourselves and exercise
  // the actual Electron Host process directly. The released executable and
  // its normal Job Owner behavior are unchanged.
  env: { ...process.env, LOCALAPPDATA: isolatedLocal, HH_CLI_JOB_BOUND: "1",
    HH_RELEASE_SMOKE_EPHEMERAL_VENDOR: "1" },
});
child.stdout.on("data", bytes => stdout.push(String(bytes)));
child.stderr.on("data", bytes => stderr.push(String(bytes)));
const finished = new Promise(settle => {
  child.once("error", error => settle({ error: error.message }));
  child.once("close", (code, signal) => settle({ code, signal }));
});
const durationMs = 15000;
let timer;
const result = await Promise.race([finished, new Promise(settle => {
  timer = setTimeout(() => settle({ running: true }), durationMs);
})]);
clearTimeout(timer);
// Kill only the process tree that this test created, then await the Electron
// process exit. Windows may retain locked Chromium DIPS/LOG handles briefly.
if (child.pid && child.exitCode === null && child.signalCode === null) {
  spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
  await Promise.race([finished, new Promise(settle => setTimeout(settle, 3000))]);
}
const extensionFile = join(isolatedLocal, "Homegrowh Harness", "profile", "extensions-installed.json");
const extensionArtifacts = extensionBuildDirectories.every(directory =>
  ["direct-entry.mjs","extension.toml","icon.svg","dist/standalone-http.mjs"].every(file =>
    existsSync(join(stage,"resources/app/plugins",directory,file))));
const legacyExtensionStateAbsent = !existsSync(extensionFile);
const mcp = existsSync(join(configRoot, "mcp.toml")) ? parse(readFileSync(join(configRoot, "mcp.toml"), "utf8")) : null;
const out = { process: result, nativeHandshake, extensionArtifacts, legacyExtensionStateAbsent,
  mcpEmpty: !!mcp && Object.keys(mcp).length === 0,
  stateCreated: existsSync(join(configRoot, "runtimev2.toml")),
  modelConfigCreated: existsSync(join(configRoot, "settings.toml")),
  stderr: stderr.join("").slice(-3500), stdout: stdout.join("").slice(-1500) };
console.log(JSON.stringify(out, null, 2));
for (const [path, previous] of configSnapshot) {
  if (previous === null) await rm(path, { force: true });
  else await writeFile(path, previous);
}
// Retain isolated first-run files on a failure for diagnosis. The success
// fixture is ephemeral and is always stored outside any production user data.
const ok = result.running && out.stateCreated && out.modelConfigCreated && out.mcpEmpty
  && extensionArtifacts && legacyExtensionStateAbsent
  && !/"type":"(?:system_error|dependency_error|protocol_error)"/.test(out.stderr);
if (!ok) {
  console.error(`Smoke failed; diagnostics retained at ${isolatedLocal}`);
  process.exitCode = 1;
} else {
  let cleaned = false;
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      await rm(isolatedLocal, { recursive: true, force: true, maxRetries: 2, retryDelay: 200 });
      cleaned = true;
      break;
    } catch (cause) {
      if (!["EBUSY", "EPERM", "ENOTEMPTY"].includes(cause.code)) throw cause;
      await new Promise(settle => setTimeout(settle, 300 * (attempt + 1)));
    }
  }
  if (!cleaned) console.warn(`Smoke passed; locked test files retained at ${isolatedLocal}`);
}
