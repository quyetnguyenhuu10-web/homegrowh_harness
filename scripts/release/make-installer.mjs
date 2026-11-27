import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { constants, createReadStream, existsSync } from "node:fs";
import { copyFile, readFile, readdir, writeFile } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sourceRoot } from "./audit.mjs";
import { assertReleaseOAuthClean } from "./oauth-guard.mjs";
import { validatePackagedProtocolToolRules } from "./protocol-rules.mjs";

const run = promisify(execFile);
const index = process.argv.indexOf("--name");
const name = index < 0 ? "win-x64-portable" : process.argv[index + 1];
if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) throw new Error("Invalid staged release name");
const stage = resolve(sourceRoot, "build/release-dist", name);
const manifest = JSON.parse(await readFile(join(stage, "distribution-manifest.json"), "utf8"));
if (manifest.distribution !== "portable-preview" || manifest.platform !== "win32-x64")
  throw new Error("Installer requires a known Windows x64 portable stage");
if (!Number.isSafeInteger(manifest.trimmedModuleLocations) || !manifest.browserChunks ||
    !Number.isSafeInteger(manifest.payloadBytes) || manifest.payloadBytes <= 0)
  throw new Error("Stage was not finalized: complete module and renderer-chunk pruning before packaging");
const product = join(stage, "Homegrowh Harness.exe");
if (!existsSync(product) || !existsSync(join(stage, "resources", "app", "first-run.cjs")))
  throw new Error("Staged release is incomplete");
await assertReleaseOAuthClean(join(stage, "resources", "app"));
validatePackagedProtocolToolRules(join(stage, "resources", "app"));
async function sha(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}
const criticalPaths = {
  "Homegrowh Harness.exe": product,
  native: join(stage, "resources/runtime/bin/homegrowth_harness.exe"),
  node: join(stage, "resources/runtime/bin/node/node.exe"),
  desktop: join(stage, "resources/app/host/desktop/dist/main.cjs"),
  sessionBackend: join(stage, "resources/app/session-backend/bin/hh-root-transport-g4.exe"),
  workspaceBackend: join(stage, "resources/app/bin/hh-chat-backend.exe"),
  vendorBackend: join(stage, "resources/app/bin/hh-vendor-backend.exe"),
  hostRuntime: join(stage, "resources/app/bin/hh-host-runtime.exe"),
  workspaceFrontend: join(stage, "resources/app/workspace-frontend/dist/index.html"),
  workspaceFrontendServer: join(stage, "resources/app/workspace-frontend/server.mjs"),
  workspaceFrontendSurface: join(stage, "resources/app/workspace-frontend/surface-process.mjs"),
  overlay: join(stage, "resources/runtime/bin/computer_use_overlay/RippleOverlay.exe"),
  jobOwner: join(stage, "resources/runtime/bin/job_owner.exe"),
};
for (const [key, file] of Object.entries(criticalPaths)) {
  if (!manifest.criticalSha256?.[key] || await sha(file) !== manifest.criticalSha256[key])
    throw new Error(`Staged release artifact differs from the staging manifest: ${key}`);
}
if (manifest.vcRuntime?.deployment !== "app-local")
  throw new Error("Stage must bundle the app-local Visual C++ runtime before packaging");
for (const target of [stage, join(stage, "resources/runtime/bin"), join(stage, "resources/runtime/bin/node"),
  join(stage, "resources/app/bin"), join(stage, "resources/app/session-backend/bin")])
  for (const dll of manifest.vcRuntime.files) {
    if (!/^[a-z0-9_]+\.dll$/i.test(dll) || !existsSync(join(target, dll)))
      throw new Error(`Missing or unsafe bundled VC runtime: ${dll}`);
  }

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
// Every release has an explicit version and never overwrites earlier Setup files.
const output = resolve(sourceRoot, "build/release-dist", `Homegrowth-Harness-Setup-${version}-win-x64.exe`);
const legacyOutput = resolve(sourceRoot, "build/release-dist", `Homegrowh-Harness-Setup-${version}-win-x64.exe`);
// Older installed updaters look for the misspelled asset name. Publish a
// byte-identical compatibility copy; never replace a previous release.
for (const file of [output, `${output}.sha256`, legacyOutput, `${legacyOutput}.sha256`])
  if (existsSync(file)) throw new Error(`Installer artifact already exists: ${file}`);
const script = fileURLToPath(new URL("./installer.nsi", import.meta.url));
const numericVersion = version.split("-")[0].split(".").map(Number);
if (numericVersion.some(part => part > 65535)) throw new Error("Windows version fields exceed 65535");
// NSIS uses Win32 MAX_PATH even on Windows installations where long paths
// happen to be enabled. Reject an unsupported destination before extracting.
let maxInstallDir = 230;
for (const entry of await readdir(stage, { recursive: true, withFileTypes: true })) {
  const length = relative(stage, join(entry.parentPath, entry.name)).length;
  maxInstallDir = Math.min(maxInstallDir, (entry.isDirectory() ? 247 : 259) - 5 - length);
}
if (maxInstallDir < 60) throw new Error("Payload has paths too long for a normal per-user installation");
// Keep the compiler's original output flowing to the release dashboard
// while NSIS is compressing, rather than buffering it until completion.
await new Promise((done, fail) => {
  const compiler = spawn(makensis, [`/DHH_STAGE=${stage}`, `/DHH_OUTPUT=${output}`,
  `/DHH_VERSION=${version}`, `/DHH_FILE_VERSION=${numericVersion.join(".")}.0`,
  `/DHH_INSTALLED_KB=${Math.ceil(manifest.payloadBytes / 1024)}`,
  `/DHH_MAX_INSTALLDIR=${maxInstallDir}`, script],
  { windowsHide: true, stdio: "inherit" });
  compiler.once("error", fail);
  compiler.once("close", (code, signal) => code === 0 ? done() :
    fail(Error("NSIS failed (exit=" + (code ?? signal) + ")")));
});
const digest = await sha(output);
await writeFile(`${output}.sha256`, `${digest} *${output.split(/[\\/]/).at(-1)}\n`, { flag: "wx" });
await copyFile(output, legacyOutput, constants.COPYFILE_EXCL);
await writeFile(`${legacyOutput}.sha256`, `${digest} *${basename(legacyOutput)}\n`, { flag: "wx" });
console.log(JSON.stringify({ ok: true, output, legacyOutput, sha256: digest, source: stage }, null, 2));
