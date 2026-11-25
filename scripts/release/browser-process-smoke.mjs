import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { sourceRoot } from "./audit.mjs";

/** Exercise the actual packaged Browser worker via the same Electron runner as dev. */
const flag = process.argv.indexOf("--name");
const name = flag >= 0 ? process.argv[flag + 1] : "win-x64-portable";
if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name ?? ""))
  throw new Error("Invalid Browser smoke stage name");
const stage = resolve(sourceRoot, "build/release-dist", name);
const appRoot = join(stage, "resources", "app");
const electron = join(appRoot, "host", "desktop", "node_modules", "electron", "dist", "electron.exe");
const workerPath = join(appRoot, "host", "desktop", "runtime", "managed_worker.mjs");
const manifestPath = join(appRoot, "plugins", "browser", "plugin.json");
for (const file of [electron, workerPath, manifestPath])
  if (!existsSync(file)) throw new Error(`Missing packaged Browser artifact: ${file}`);
const { createProcessBuffer } = await import(pathToFileURL(join(appRoot,
  "package", "plugin", "runtime", "process_buffer.mjs")).href);
const profile = await mkdtemp(join(sourceRoot, "build/release-dist", ".browser-smoke-"));
const previous = process.env.HH_BROWSER_PROFILE_DIR;
process.env.HH_BROWSER_PROFILE_DIR = profile;
const buffer = createProcessBuffer(pathToFileURL(workerPath), {
  args: [manifestPath, "serial"], electron: true, executable: electron,
});
try {
  const request = async (api, input = {}) => {
    const deadline = AbortSignal.timeout(15000);
    return Promise.race([
      buffer.invoke({ api, input }),
      new Promise((_resolve, reject) => deadline.addEventListener("abort",
        () => reject(new Error("Browser worker timeout")), { once: true })),
    ]);
  };
  const described = await request(2);
  if (described.error || described.value?.pluginId !== "browser")
    throw new Error(`Browser describe failed: ${JSON.stringify(described)}`);
  const opened = await request(3, {
    instanceId: "packaged-browser-smoke", rendererOrigin: "http://127.0.0.1:23456",
  });
  if (opened.error || !opened.value?.url)
    throw new Error(`Browser open failed: ${JSON.stringify(opened)}`);
  const page = await fetch(opened.value.url, { signal: AbortSignal.timeout(6000) });
  if (page.status !== 200 || !(await page.text()).includes("Browser Extension"))
    throw new Error(`Packaged Browser panel failed HTTP ${page.status}`);
  const closed = await request(4, { instanceId: "packaged-browser-smoke" });
  if (closed.error || closed.value?.closed !== true)
    throw new Error(`Browser close failed: ${JSON.stringify(closed)}`);
  console.log(JSON.stringify({ ok: true, executable: electron, panelHTTP: 200 }));
} finally {
  await buffer.close();
  if (previous === undefined) delete process.env.HH_BROWSER_PROFILE_DIR;
  else process.env.HH_BROWSER_PROFILE_DIR = previous;
  await rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
}
