import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, readFile, writeFile, copyFile } from "node:fs/promises";
import { join, resolve, basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { sourceRoot } from "./audit.mjs";

// Runs the REAL setup/uninstaller, not an unpacking simulation. NSIS reads
// Windows' actual per-user LOCALAPPDATA (ignoring a child-process env override).
// This mutates the live conversation.toml; do not run as an automatic build
// gate or silently against an account with real user data.
if (!process.argv.includes("--allow-user-profile-write"))
  throw new Error("Installer smoke modifies the current Windows profile. Explicit --allow-user-profile-write is required.");
const exec = promisify(execFile);
const setup = resolve(process.argv[2] || "");
if (process.platform !== "win32" || !existsSync(setup) || !setup.startsWith(resolve(sourceRoot, "build/release-dist") + "\\"))
  throw new Error("Pass the Setup.exe inside build/release-dist on Windows");
const fixture = join(sourceRoot, "build/release-dist", `.installer-smoke-${randomUUID().slice(0, 8)}`);
const install = join(fixture, "Selected Folder");
const key = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\HomegrowhHarnessPreview";
const registryBackup = join(fixture, "previous-uninstall.reg");
// NSIS resolves $SMPROGRAMS through Windows known folders, not the APPDATA
// environment variable (which can be redirected by a build/test shell).
const knownFolder = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
  "[Environment]::GetFolderPath('Programs')"]);
const programs = knownFolder.stdout.trim();
if (!programs) throw new Error("Cannot resolve the Windows per-user Start menu");
const links = [join(programs, "Homegrowth Harness Preview/Homegrowth Harness.lnk"),
  join(programs, "Homegrowth Harness Preview/Uninstall.lnk")];
const legacyLinks = [join(programs, "Homegrowh Harness Preview/Homegrowh Harness.lnk"),
  join(programs, "Homegrowh Harness Preview/Uninstall.lnk")];
const savedLinks = [];
await mkdir(fixture, { recursive: true });
let hadRegistry = false, installed = false;
const report = { setup: basename(setup), checks: [], fixture };
// The unpacked production tree contains tens of thousands of files. Real-time
// antivirus/slow disks can make extraction and removal take several minutes.
const installOptions = { timeout: 20 * 60 * 1000, windowsVerbatimArguments: true };
async function uninstallFixture() {
  const uninstaller = join(install, "Uninstall.exe");
  // Exercise the normal NSIS self-copy handoff, which can delete the original
  // executable. Running in place with _?= leaves that executable locked.
  const deadline = Date.now() + 15 * 60 * 1000;
  await exec(uninstaller, ["/S"], { timeout: 15 * 60 * 1000 });
  while (existsSync(uninstaller) || existsSync(join(install, "app"))) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for the uninstall payload to be removed");
    await delay(250);
  }
}
function checked(message) { report.checks.push(message); console.error(`PASS: ${message}`); }
try {
  try { await exec("reg.exe", ["query", key]); hadRegistry = true; }
  catch (error) { if (error.code !== 1) throw error; }
  if (hadRegistry) await exec("reg.exe", ["export", key, registryBackup, "/y"]);
  const allLinks = [...links, ...legacyLinks];
  for (let i = 0; i < allLinks.length; i++) {
    if (existsSync(allLinks[i])) {
      const backup = join(fixture, `previous-shortcut-${i}.lnk`);
      await copyFile(allLinks[i], backup); savedLinks.push([allLinks[i], backup]);
    }
  }
  // A rejected target must return failure, without touching unrelated files.
  const unsafe = join(fixture, "Foreign Project");
  await mkdir(unsafe);
  await writeFile(join(unsafe, "CMakeLists.txt"), "preserve-me\n");
  let rejected = false;
  try { await exec(setup, ["/S", `/D=${unsafe}`], { timeout: 60000, windowsVerbatimArguments: true }); }
  catch (error) { assert.equal(error.code, 2); rejected = true; }
  assert.ok(rejected, "Setup must reject source/project directories");
  assert.equal(await readFile(join(unsafe, "CMakeLists.txt"), "utf8"), "preserve-me\n");
  assert.equal(existsSync(join(unsafe, "app")), false);
  checked("unsafe project directory rejected");
  const longTarget = join(fixture, "x".repeat(160));
  await assert.rejects(exec(setup, ["/S", `/D=${longTarget}`],
    { timeout: 60000, windowsVerbatimArguments: true }), { code: 2 });
  assert.equal(existsSync(longTarget), false);
  checked("overlong directory rejected before extraction");
  console.error(`Installing into ${install}`);

  await exec(setup, ["/S", `/D=${install}`], installOptions);
  installed = true;
  assert.equal(await readFile(join(install, ".homegrowh-managed-install"), "utf8"), "HomegrowhHarness:NSIS:1");
  assert.ok(existsSync(join(install, "Uninstall.exe")));
  for (const link of links) assert.ok(existsSync(link), `Missing shortcut: ${link}`);
  const registration = await exec("reg.exe", ["query", key, "/v", "InstallLocation"]);
  assert.ok(registration.stdout.includes(install));
  checked("silent install to selected path with spaces; shortcuts and Windows uninstall entry");
  const iconExe = join(install, "app", "Homegrowh Harness.exe");
  const iconFile = join(install, "app", "resources", "app", "host", "desktop", "homegrowth_harness.ico");
  const manifest = JSON.parse(await readFile(join(install, "app", "distribution-manifest.json"), "utf8"));
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(iconExe)) digest.update(chunk);
  assert.equal(digest.digest("hex"), manifest.criticalSha256["Homegrowh Harness.exe"]);
  assert.ok(existsSync(iconFile));
  const shortcuts = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:HH_ICON_SHORTCUT); $s.IconLocation"],
    { windowsHide: true, env: { ...process.env, HH_ICON_SHORTCUT: links[0] } });
  assert.ok(shortcuts.stdout.trim().toLowerCase().startsWith(iconFile.toLowerCase()),
    "Start-menu shortcut must use the packaged Homegrowh icon");
  checked("installed executable preserves icon-patched stage bytes and Start-menu shortcut targets bundled icon");
  const native = join(install, "app/resources/runtime/bin/homegrowth_harness.exe");
  const nativeResult = await exec(native, ["--help"], { timeout: 15000 });
  assert.match(nativeResult.stdout, /session_runtime_v2/);
  checked("installed native executable launches");
  const boot = await exec(process.execPath, [join(sourceRoot, "scripts/release/smoke.mjs"),
    "--directory", join(install, "app")], { timeout: 90000, maxBuffer: 4 * 1024 * 1024 });
  report.boot = JSON.parse(boot.stdout);
  assert.doesNotMatch(report.boot.stderr ?? "", /Managed plugin could not load|Cannot find module/,
    "No extension may fail loading its required packaged Node modules");
  checked("installed Electron starts with standalone extension artifacts, no legacy install registry, and empty MCP config");
  const gitModule = join(install, "app", "resources/app/plugins/github/node_modules/dugite");
  const nodeRuntime = join(install, "app", "resources/runtime/bin/node/node.exe");
  await exec(nodeRuntime, ["-e", `const {resolveGitBinary}=require(process.argv[1]); const path=require('node:path'); const cp=require('node:child_process'); const binary=resolveGitBinary(path.join(process.argv[1],'git')); const result=cp.spawnSync(binary,['--version'],{encoding:'utf8',windowsHide:true}); if(result.error||result.status!==0||!result.stdout.startsWith('git version ')) throw Error('Packaged Dugite native Git is missing or broken: '+binary);`, gitModule], {
    timeout: 25000, windowsHide: true,
  });
  checked("installed Git extension resolves dugite's compiled CommonJS runtime and runs bundled native Git");
  const codex = await exec(process.execPath,
    [join(sourceRoot, "scripts/release/codex-gateway-smoke.mjs"),
      "--directory", join(install, "app")],
    { timeout: 35000, maxBuffer: 4 * 1024 * 1024 });
  report.codex = JSON.parse(codex.stdout);
  assert.equal(report.codex.ok, true);
  checked("installed Codex account adapter reads native/database TOML, handles synthetic quota and serves standalone HTTP");
  // Do not set HH_CLI_JOB_BOUND here: exercise the actual installed
  // Start-menu/Explorer re-exec through Job Owner, not only the direct
  // Electron shortcut used by smoke.mjs.
  const launch = await exec(process.execPath, [join(sourceRoot, "scripts/release/shortcut-launch-smoke.mjs"),
    "--directory", join(install, "app")], { timeout: 55000, maxBuffer: 4 * 1024 * 1024 });
  report.shortcut = JSON.parse(launch.stdout);
  assert.equal(report.shortcut.ok, true);
  checked("normal installed shortcut starts an owned, running Electron Host");
  // Installed workspace backend is a Rust executable; the real API smoke
  // below exercises repository writes using the explicit runtime locator.
  const workspaceBackend = await readFile(join(install, "app",
    "resources/app/bin/hh-chat-backend.exe"));
  assert.equal(workspaceBackend.subarray(0, 2).toString("ascii"), "MZ");
  const hostRuntime = await readFile(join(install, "app", "resources/app/bin/hh-host-runtime.exe"));
  assert.equal(hostRuntime.subarray(0, 2).toString("ascii"), "MZ");
  assert.equal(existsSync(join(install, "app", "resources/app/host/runtime/dist/main.public.js")), false);
  checked("installed Host Runtime is a Rust executable, without a TypeScript Host fallback");
  const fileLock = await exec("cargo", ["test", "--locked", "--manifest-path",
    join(sourceRoot, "workspace-backend/Cargo.toml"), "--test", "native_file_lock", "--", "--ignored"], {
    cwd: sourceRoot, env: { ...process.env,
      HH_TEST_NATIVE_EXE: join(install, "app", "resources/runtime/bin/homegrowth_harness.exe") },
    timeout: 300000, maxBuffer: 4 * 1024 * 1024,
  });
  assert.match(fileLock.stdout, /1 passed; 0 failed/);
  checked("Rust Workspace uses the installed native file-lock capability, including actual contention");
  const workspaceApi = await exec(process.execPath,
    [join(sourceRoot, "scripts/release/workspace-api-smoke.mjs"),
      "--directory", join(install, "app")],
    { timeout: 90000, maxBuffer: 4 * 1024 * 1024 });
  report.workspaceApi = JSON.parse(workspaceApi.stdout);
  assert.equal(report.workspaceApi.ok, true);
  checked("installed Chat Workspace reads initialized TOML and serves real conversation/permission API requests");
  const deployed = await exec(process.execPath, [join(sourceRoot, "scripts/release/extension-deploy-smoke.mjs"),
    "--directory", join(install, "app")], { timeout: 90000, maxBuffer: 4 * 1024 * 1024 });
  report.agentExtension = JSON.parse(deployed.stdout);
  assert.equal(report.agentExtension.ok, true);
  checked("installed Host builds a known extension fixture using bundled Node/npm/esbuild without global tools");
  await writeFile(join(install, "unrelated-user-file.txt"), "keep\n");
  if (!process.argv.includes("--skip-reinstall")) {
    console.error("Reinstalling into the same managed folder");
    await exec(setup, ["/S", `/D=${install}`], installOptions);
    assert.equal(await readFile(join(install, "unrelated-user-file.txt"), "utf8"), "keep\n");
    checked("reinstall in managed directory preserves unrelated file");
  }
  console.error("Running the installed uninstaller");
  await uninstallFixture();
  installed = false;
  assert.equal(existsSync(join(install, "app")), false);
  assert.equal(await readFile(join(install, "unrelated-user-file.txt"), "utf8"), "keep\n");
  checked("uninstall removes owned payload and preserves unrelated file");
  report.ok = true;
} catch (error) {
  report.ok = false;
  report.failure = { message: error.message, code: error.code, killed: error.killed, signal: error.signal };
  throw error;
} finally {
  // Best-effort fixture uninstall before restoring the real user's metadata.
  if (installed && existsSync(join(install, "Uninstall.exe"))) {
    try { await uninstallFixture(); }
    catch (error) { report.cleanupError = error.message; }
  }
  if (hadRegistry) await exec("reg.exe", ["import", registryBackup]);
  else {
    try { await exec("reg.exe", ["delete", key, "/f"]); }
    catch (error) {
      if (error.code !== 1) { report.registryRestoreError = error.message; report.ok = false; process.exitCode = 1; }
    }
  }
  for (const [target, backup] of savedLinks) {
    await mkdir(resolve(target, ".."), { recursive: true });
    await copyFile(backup, target);
  }
  await writeFile(join(fixture, "report.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
  // Keep diagnostics/report; only successful installer-owned test payload was removed.
}
