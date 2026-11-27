import { spawn, spawnSync, execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { copyFile, mkdir, open, unlink, readFile, stat } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { npmCli } from "../bootstrap-dependencies.mjs";
import { BuildDashboard } from "./build-dashboard.mjs";

const repository = resolve(import.meta.dirname, "../..");
const usage = "npm run release:build -- 1.0.3 [--plan] [--install-deps]";

export function parseReleaseArgs(args) {
  let version, plan = false, installDeps = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--version" && version === undefined) version = args[++i];
    else if (!args[i].startsWith("-") && version === undefined) version = args[i];
    else if (args[i] === "--plan" && !plan) plan = true;
    else if (args[i] === "--install-deps" && !installDeps) installDeps = true;
    else throw Error(usage);
  }
  if (!/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(version ?? "") ||
      version.split("-")[0].split(".").some(part => Number(part) > 65535))
    throw Error("A Windows-compatible release version is required. " + usage);
  const name = "internal-win-x64-" + version.toLowerCase().replaceAll(".", "-");
  if (name.length > 64) throw Error("Release version is too long");
  return { version, name, plan, installDeps };
}

export function releasePlan({ root = repository, version, name, installDeps = false,
  node = process.execPath, npm = npmCli(root) }) {
  const build = join(root, "build", "release-native-vs2022");
  const nativeBin = join(build, "runtime", "bin");
  const standalone = join(build, "standalone");
  const cmake = join(build, "cmake");
  const dist = join(root, "build", "release-dist");
  const installer = join(dist, "Homegrowth-Harness-Setup-" + version + "-win-x64.exe");
  const steps = [];
  const command = (label, executable, args) => steps.push({ label, executable, args });
  const script = (label, path, ...args) => command(label, node, [join(root, path), ...args]);
  const buildPackage = (owner, action = "build") =>
    command(owner + " " + action, node, [npm, "--prefix", join(root, owner), "run", action]);
  if (installDeps) script("Prepare dependencies", "scripts/bootstrap-dependencies.mjs");
  // A separate cache AND output tree prevent reuse of the developer's VS2019
  // cache, Debug Job Owner, or currently installed production executable.
  command("Configure native VS2022 x64", "cmake", ["-S", root, "-B", cmake,
    "-G", "Visual Studio 17 2022", "-A", "x64",
    "-DHH_EXECUTABLE_DIR:PATH=" + nativeBin,
    "-DHH_STANDALONE_DEBUG_DIR:PATH=" + standalone,
    "-DHH_USE_REPOSITORY_EXECUTABLE_DIR=OFF", "-DHH_BUILD_TESTS=OFF",
    "-DHH_PACKAGE_RUNTIME_TOOLS=ON", "-DCMAKE_SUPPRESS_REGENERATION=ON"]);
  command("Build native C++ Release", "cmake", ["--build", cmake, "--config", "Release",
    "--target", "homegrowth_harness_cli", "--parallel", "2"]);
  steps.push({ label: "Stage Release Job Owner", from: join(standalone, "job_owner.exe"),
    to: join(nativeBin, "job_owner.exe") });
  for (const [owner, target] of [["session-backend", "build"], ["workspace-backend", "build"],
    ["host/runtime", "target"], ["vendor-backend", "target"]])
    command(owner + " Rust Release", "cargo", ["build", "--locked", "--release",
      "--manifest-path", join(root, owner, "Cargo.toml"), "--target-dir", join(root, owner, target)]);
  for (const owner of ["lib/parse-token", "lib/tool-status"]) buildPackage(owner);
  buildPackage("host/desktop", "build:js");
  buildPackage("plugins/native-mcp");
  buildPackage("plugins/terminal");
  buildPackage("workspace-frontend", "typecheck");
  buildPackage("host/desktop", "typecheck");
  script("Verify native protocol", "scripts/release/native-protocol-smoke.mjs",
    join(nativeBin, "homegrowth_harness.exe"));
  script("Audit release inputs", "scripts/release/audit.mjs");
  command("Release regression tests", node, ["--test", ...readdirSync(join(root, "scripts/release"))
    .filter(file => file.endsWith(".test.mjs")).sort().map(file => join(root, "scripts/release", file))]);
  script("Stage offline distribution", "scripts/release/stage.mjs", "--name", name, "--version", version);
  script("Boot packaged Desktop and backends", "scripts/release/smoke.mjs", "--name", name);
  script("Compile NSIS Setup and SHA-256", "scripts/release/make-installer.mjs", "--name", name);
  return { root, version, name, build, nativeBin, dist, installer, steps };
}

export function findVcRedist(env = process.env) {
  if (env.HH_RELEASE_VC_REDIST) return resolve(env.HH_RELEASE_VC_REDIST);
  const vswhere = join(env["ProgramFiles(x86)"] ?? "C:/Program Files (x86)",
    "Microsoft Visual Studio/Installer/vswhere.exe");
  const installation = execFileSync(vswhere, ["-latest", "-products", "*", "-version", "[17.0,18.0)",
    "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-property", "installationPath"],
    { encoding: "utf8", windowsHide: true }).trim();
  if (!installation) throw Error("Visual Studio 2022 with x64 C++ Build Tools is required");
  const redist = join(installation, "VC/Redist/MSVC");
  const versions = readdirSync(redist, { withFileTypes: true }).filter(item => item.isDirectory())
    .map(item => item.name).sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
  const found = versions.map(version => join(redist, version, "x64/Microsoft.VC143.CRT"))
    .find(path => existsSync(join(path, "vcruntime140.dll")));
  if (!found) throw Error("VS2022 x64 CRT missing; set HH_RELEASE_VC_REDIST explicitly");
  return found;
}

export function runReleaseCommand(executable, args, cwd, env, reporter, signal) {
  return new Promise((done, fail) => {
    if (signal?.aborted) { fail(Error("Build cancelled")); return; }
    const child = spawn(executable, args, { cwd, env, stdio: reporter ? ["ignore", "pipe", "pipe"] : "inherit", windowsHide: true });
    let outputError;
    const cancel = () => {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        if (process.platform === "win32")
          spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        else child.kill("SIGTERM");
      }
    };
    const onData = source => bytes => {
      try { reporter.write(source, bytes); }
      catch (cause) { outputError = cause; cancel(); }
    };
    if (reporter) {
      child.stdout.on("data", onData("stdout"));
      child.stderr.on("data", onData("stderr"));
    }
    signal?.addEventListener("abort", cancel, { once: true });
    child.once("error", cause => { signal?.removeEventListener("abort", cancel); fail(cause); });
    child.once("close", (code, exitSignal) => {
      signal?.removeEventListener("abort", cancel);
      if (outputError) fail(outputError);
      else if (signal?.aborted) fail(Error("Build cancelled"));
      else if (code === 0) done();
      else fail(Error(executable + " failed (exit=" + (code ?? exitSignal) + ")"));
    });
  });
}

export async function executeReleaseSteps(plan, env, execute = runReleaseCommand, copy = copyFile, reporter, signal) {
  for (const [i, step] of plan.steps.entries()) {
    if (signal?.aborted) throw Error("Build cancelled");
    if (reporter) reporter.start(i, step);
    else console.log("[Release " + (i + 1) + "/" + plan.steps.length + "] " + step.label);
    try {
      if (step.executable) await execute(step.executable, step.args, plan.root, env, reporter, signal);
      else await copy(step.from, step.to);
      if (signal?.aborted) throw Error("Build cancelled");
      reporter?.finish(i, true);
    } catch (cause) {
      reporter?.finish(i, false);
      throw Error("Release stopped at: " + step.label, { cause });
    }
  }
}

// A forcibly terminated build cannot execute its finally block. Reclaim
// only a well-formed lock whose recorded process definitely no longer
// exists. Never mistake a live PID, access denial, or a just-created
// (empty) lock for a stale one.
export function lockOwnerAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (cause) {
    if (cause.code === "ESRCH") return false;
    throw cause;
  }
}

export async function acquireReleaseLock(path, { alive = lockOwnerAlive, report = console.log } = {}) {
  async function claim() {
    const handle = await open(path, "wx");
    try {
      await handle.writeFile(String(process.pid) + "\n");
      return handle;
    } catch (cause) {
      await handle.close();
      await unlink(path);
      throw cause;
    }
  }
  try { return await claim(); }
  catch (cause) { if (cause.code !== "EEXIST") throw cause; }

  // Only one contender may reclaim a stale lock. Re-read under this
  // short-lived guard, since another contender could already have won.
  const guardPath = path + ".recovery";
  let guard;
  try { guard = await open(guardPath, "wx"); }
  catch (cause) {
    if (cause.code === "EEXIST")
      throw Error("Release lock recovery is already in progress: " + guardPath);
    throw cause;
  }
  try {
    let contents;
    try { contents = (await readFile(path, "utf8")).trim(); }
    catch (cause) {
      if (cause.code === "ENOENT") return await claim();
      throw cause;
    }
    const pid = Number(contents);
    if (!/^\d+$/.test(contents) || !Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff)
      throw Error("Release lock has no valid owner PID; refusing automatic removal: " + path);
    if (alive(pid))
      throw Error("Another release build holds the lock (PID " + pid + "). Stop it before retrying.");
    await unlink(path);
    report("[Release] Reclaimed stale lock from exited PID " + pid);
    return await claim();
  } finally {
    await guard.close();
    await unlink(guardPath);
  }
}

export async function buildInstaller(args = process.argv.slice(2)) {
  const options = parseReleaseArgs(args);
  const plan = releasePlan(options);
  if (options.plan) { console.log(JSON.stringify(plan, null, 2)); return; }
  if (process.platform !== "win32" || process.arch !== "x64")
    throw Error("Windows x64 build machine required");
  for (const path of [plan.installer, plan.installer + ".sha256", join(plan.dist, plan.name),
    join(plan.dist, "." + plan.name + "-building")])
    if (existsSync(path)) throw Error("Refusing to overwrite release artifact: " + path);
  const env = { ...process.env, HH_EXECUTABLE_DIR: plan.nativeBin,
    HH_RELEASE_NATIVE_BIN: plan.nativeBin, HH_RELEASE_VC_REDIST: findVcRedist(),
    npm_execpath: npmCli(plan.root) };
  await mkdir(plan.build, { recursive: true });
  const lockPath = join(plan.build, "release.lock");
  const lock = await acquireReleaseLock(lockPath);
  let reporter;
  const cancellation = new AbortController();
  const cancel = () => cancellation.abort();
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  let result;
  try {
    const logs = join(plan.build, "logs");
    await mkdir(logs, { recursive: true });
    const logPath = join(logs, plan.name + "-" + randomUUID() + ".log");
    reporter = new BuildDashboard(plan, logPath);
    await executeReleaseSteps(plan, env, runReleaseCommand, copyFile, reporter, cancellation.signal);
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(plan.installer)) {
      if (cancellation.signal.aborted) throw Error("Build cancelled");
      hash.update(chunk);
    }
    const digest = hash.digest("hex");
    const declared = (await readFile(plan.installer + ".sha256", "utf8")).trim().split(/\s+/)[0];
    if (digest !== declared) throw Error("Installer SHA-256 mismatch");
    result = { ok: true, version: plan.version, installer: plan.installer,
      bytes: (await stat(plan.installer)).size, sha256: digest, checksum: plan.installer + ".sha256", log: logPath };
  } finally {
    try { reporter?.close(); }
    finally {
      process.removeListener("SIGINT", cancel);
      process.removeListener("SIGTERM", cancel);
      await lock.close();
      await unlink(lockPath);
    }
  }
  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildInstaller().catch(error => { console.error(error); process.exitCode = 1; });
}
