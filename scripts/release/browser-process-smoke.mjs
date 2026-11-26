import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { sourceRoot } from "./audit.mjs";
import { openExecutionSmoke } from "./execution-worker-smoke.mjs";

/** Exercise the actual packaged Browser worker via the same Electron runner as dev. */
const flag = process.argv.indexOf("--name");
const name = flag >= 0 ? process.argv[flag + 1] : "win-x64-portable";
if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name ?? ""))
  throw new Error("Invalid Browser smoke stage name");
const stage = resolve(sourceRoot, "build/release-dist", name);
const appRoot = join(stage, "resources", "app");
const electron = join(appRoot, "host", "desktop", "node_modules", "electron", "dist", "electron.exe");
const workerPath = join(appRoot, "host", "runtime", "runtime", "execution_worker.mjs");
const manifestPath = join(appRoot, "plugins", "browser", "plugin.json");
for (const file of [electron, workerPath, manifestPath])
  if (!existsSync(file)) throw new Error(`Missing packaged Browser artifact: ${file}`);
const profile = await mkdtemp(join(sourceRoot, "build/release-dist", ".browser-smoke-"));
let buffer;
try {
  buffer = await openExecutionSmoke({ executable: electron, worker: workerPath,
    manifest: manifestPath, cwd: appRoot, electron: true,
    environment: { ...process.env, HH_BROWSER_PROFILE_DIR: profile } });
  const described = await buffer.invoke("describe");
  if (described.error || described.value?.pluginId !== "browser")
    throw new Error(`Browser describe failed: ${JSON.stringify(described)}`);
  const opened = await buffer.invoke("open", {
    instanceId: "packaged-browser-smoke", rendererOrigin: "http://127.0.0.1:23456",
  });
  if (opened.error || !opened.value?.url)
    throw new Error(`Browser open failed: ${JSON.stringify(opened)}`);
  const page = await fetch(opened.value.url, { signal: AbortSignal.timeout(6000) });
  if (page.status !== 200 || !(await page.text()).includes("Browser Extension"))
    throw new Error(`Packaged Browser panel failed HTTP ${page.status}`);
  const closed = await buffer.invoke("close", { instanceId: "packaged-browser-smoke" });
  if (closed.error || closed.value?.closed !== true)
    throw new Error(`Browser close failed: ${JSON.stringify(closed)}`);
  console.log(JSON.stringify({ ok: true, executable: electron, panelHTTP: 200 }));
} finally {
  await buffer?.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
}
