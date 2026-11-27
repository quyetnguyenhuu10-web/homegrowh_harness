import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { sourceRoot } from "./audit.mjs";
import { openStandaloneSmoke } from "./standalone-http-smoke.mjs";

/** Exercise the actual packaged standalone Browser HTTP app. */
const flag = process.argv.indexOf("--name");
const name = flag >= 0 ? process.argv[flag + 1] : "win-x64-portable";
if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name ?? ""))
  throw new Error("Invalid Browser smoke stage name");
const stage = resolve(sourceRoot, "build/release-dist", name);
const appRoot = join(stage, "resources", "app");
const node = join(stage, "resources/runtime/bin/node/node.exe");
const entry = join(appRoot, "plugins/browser/direct-entry.mjs");
for (const file of [node, entry])
  if (!existsSync(file)) throw new Error(`Missing packaged Browser artifact: ${file}`);
const profile = await mkdtemp(join(sourceRoot, "build/release-dist", ".browser-smoke-"));
let buffer;
try {
  buffer = await openStandaloneSmoke({ executable: node, entry, cwd: appRoot,
    environment: { ...process.env, HH_BROWSER_PROFILE_DIR: profile } });
  const opened = await buffer.request("/open", {query:"packaged browser smoke"});
  if (!opened.url)
    throw new Error(`Browser open failed: ${JSON.stringify(opened)}`);
  const page = await fetch(opened.url, { signal: AbortSignal.timeout(6000) });
  if (page.status !== 200 || !(await page.text()).includes("Browser Extension"))
    throw new Error(`Packaged Browser panel failed HTTP ${page.status}`);
  await buffer.close();
  console.log(JSON.stringify({ ok: true, executable: node, panelHTTP: 200 }));
} finally {
  await buffer?.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
}
