import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { resolve, join } from "node:path";
import { sourceRoot } from "./audit.mjs";

/** Launches ONLY the staged Electron binary using isolated first-run data.
 * It never changes developer configs/DBs or attaches to an existing desktop.
 * A successful boot is a preview smoke, not a Windows clean-VM acceptance test.
 */
const flag = process.argv.indexOf("--name");
const name = flag < 0 ? "win-x64-portable" : process.argv[flag + 1];
if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) throw new Error("Invalid stage name");
const stage = resolve(sourceRoot, "release-dist", name);
const app = join(stage, "Homegrowh Harness.exe");
// Unique run identity: old files/locks cannot be mistaken for this run's data.
const isolatedLocal = resolve(sourceRoot, `release-dist/.smoke-${randomUUID()}`);
if (!existsSync(app)) throw new Error(`No staged app: ${app}`);
await mkdir(isolatedLocal, { recursive: true });
const stdout = [], stderr = [];
const child = spawn(app, ["--hidden"], {
  cwd: stage, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, LOCALAPPDATA: isolatedLocal },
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
const out = { process: result,
  stateCreated: existsSync(join(isolatedLocal, "Homegrowh Harness", "config", "runtimev2.toml")),
  modelConfigCreated: existsSync(join(isolatedLocal, "Homegrowh Harness", "config", "settings.toml")),
  stderr: stderr.join("").slice(-3500), stdout: stdout.join("").slice(-1500) };
console.log(JSON.stringify(out, null, 2));
// Retain isolated first-run files on a failure for diagnosis. The success
// fixture is ephemeral and is always stored outside any production user data.
const ok = result.running && out.stateCreated && out.modelConfigCreated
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
