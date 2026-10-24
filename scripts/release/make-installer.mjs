import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sourceRoot } from "./audit.mjs";

const run = promisify(execFile);
const index = process.argv.indexOf("--name");
const name = index < 0 ? "win-x64-portable" : process.argv[index + 1];
if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) throw new Error("Invalid staged release name");
const stage = resolve(sourceRoot, "release-dist", name);
const manifest = JSON.parse(await readFile(join(stage, "distribution-manifest.json"), "utf8"));
if (manifest.distribution !== "portable-preview" || manifest.platform !== "win32-x64")
  throw new Error("Installer requires a known Windows x64 portable stage");
const product = join(stage, "Homegrowh Harness.exe");
if (!existsSync(product) || !existsSync(join(stage, "resources", "app", "first-run.cjs")))
  throw new Error("Staged release is incomplete");
async function sha(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}
if (await sha(product) !== manifest.criticalSha256?.["Homegrowh Harness.exe"])
  throw new Error("Staged release executable differs from the staging manifest");

const candidates = [process.env.HH_MAKENSIS, "C:\\Program Files (x86)\\NSIS\\makensis.exe",
  "C:\\Program Files\\NSIS\\makensis.exe", "makensis.exe"].filter(Boolean);
let makensis;
for (const path of candidates) {
  try {
    await run(path, ["/VERSION"], { windowsHide: true, timeout: 10000 });
    makensis = path;
    break;
  } catch { /* try next */ }
}
if (!makensis) throw new Error(
  "NSIS (makensis.exe) is not installed. Install NSIS or set HH_MAKENSIS to its executable path.");

const version = manifest.appVersion;
if (!/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(version))
  throw new Error("Unsupported installer version");
// This is a new installer layout with a selectable destination; never
// overwrite the previous fixed-path Setup while the developer may use it.
const output = resolve(sourceRoot, "release-dist", `Homegrowh-Harness-Setup-${version}-win-x64-select-folder.exe`);
if (existsSync(output)) throw new Error(`Installer already exists: ${output}`);
const script = fileURLToPath(new URL("./installer.nsi", import.meta.url));
await run(makensis, [`/DHH_STAGE=${stage}`, `/DHH_OUTPUT=${output}`,
  `/DHH_VERSION=${version}`, script], { windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
const digest = await sha(output);
await writeFile(`${output}.sha256`, `${digest} *${output.split(/[\\/]/).at(-1)}\n`, { flag: "wx" });
console.log(JSON.stringify({ ok: true, output, sha256: digest, source: stage }, null, 2));
