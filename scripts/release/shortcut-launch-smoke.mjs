import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { resolve, join, relative, sep, isAbsolute } from "node:path";
import { sourceRoot } from "./audit.mjs";

// Unlike smoke.mjs this test deliberately DOES NOT set HH_CLI_JOB_BOUND.
// It checks the actual Explorer/Start-menu handoff to the native Job Owner.
const flag = process.argv.indexOf("--name");
const folder = process.argv.indexOf("--directory");
const name = flag < 0 ? "win-x64-portable" : process.argv[flag + 1];
const stage = folder < 0 ? resolve(sourceRoot, "build/release-dist", name)
  : resolve(process.argv[folder + 1] ?? "");
const within = relative(resolve(sourceRoot, "build/release-dist"), stage);
if (!within || within === ".." || within.startsWith(".." + sep) || isAbsolute(within))
  throw Error("Shortcut smoke must run inside build/release-dist");
const exe = join(stage, "Homegrowh Harness.exe");
if (!existsSync(exe)) throw Error("Missing staged Desktop executable");
const isolated = await mkdtemp(join(sourceRoot, "build/release-dist/.shortcut-smoke-"));
const env = { ...process.env, LOCALAPPDATA: isolated };
delete env.HH_CLI_JOB_BOUND;
delete env.HH_EXECUTABLE_DIR;
delete env.ELECTRON_RUN_AS_NODE;
const run = promisify(execFile);
const script = `
  $parentExe = Join-Path $env:HH_SHORTCUT_STAGE 'Homegrowh Harness.exe'
  $ownerExe = Join-Path $env:HH_SHORTCUT_STAGE 'resources/runtime/bin/job_owner_host.exe'
  $owner = Get-CimInstance Win32_Process | Where-Object {
    $_.Name -eq 'job_owner_host.exe' -and $_.ExecutablePath -eq $ownerExe -and
    $_.CommandLine.Contains($parentExe)
  } | Select-Object -First 1
  if ($null -ne $owner) {
    $child = Get-CimInstance Win32_Process | Where-Object {
      $_.Name -eq 'Homegrowh Harness.exe' -and $_.ParentProcessId -eq $owner.ProcessId
    } | Select-Object -First 1
    @{ owner = $owner.ProcessId; child = if ($null -ne $child) {$child.ProcessId} else {0} } | ConvertTo-Json -Compress
  }
`;
let ownerPid;
try {
  // Match Explorer: no live console or inherited stdout/stderr handles.
  const start = spawn(exe, ["--hidden"], { cwd: stage, env, windowsHide: true,
    stdio: ["ignore", "ignore", "ignore"] });
  const first = await Promise.race([
    new Promise((done, fail) => {
      start.once("error", fail);
      start.once("exit", code => done(code));
    }),
    new Promise((_, fail) => setTimeout(() => fail(Error("Initial Electron did not exit")), 12000)),
  ]);
  if (first !== 0) throw Error(`Initial launcher exited ${first}`);
  let found;
  for (let attempt = 0; attempt < 16; attempt++) {
    const status = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      env: { ...env, HH_SHORTCUT_STAGE: stage }, timeout: 15000, windowsHide: true,
    });
    const line = status.stdout.trim();
    if (line) {
      const item = JSON.parse(line);
      if (Number.isSafeInteger(item.owner)) ownerPid = item.owner;
      if (Number.isSafeInteger(item.child) && item.child > 0) { found = item; break; }
    }
    await new Promise(done => setTimeout(done, 750));
  }
  if (!found) {
    const log = join(isolated, "Homegrowh Harness", "profile", "desktop-launch-errors.log");
    const details = existsSync(log) ? (await readFile(log, "utf8")).slice(-2200) : "(no launch log)";
    throw Error(`Shortcut Job Owner handoff failed. ${details}`);
  }
  console.log(JSON.stringify({ ok: true, initialExit: first,
    jobOwnerPid: found.owner, desktopPid: found.child, launch: "normal shortcut handoff" }));
} finally {
  // Only kill the native owner belonging to this isolated test launch.
  if (ownerPid) {
    try { await run("taskkill.exe", ["/PID", String(ownerPid), "/T", "/F"], { windowsHide: true }); }
    catch { /* owner may have exited already */ }
  }
  try { await rm(isolated, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 }); }
  catch { /* preserve only isolated diagnostic bytes if Windows still holds them */ }
}
