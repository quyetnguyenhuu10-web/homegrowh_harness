import { spawn, execFileSync } from "node:child_process";
import { mkdir, writeFile, stat, readFile } from "node:fs/promises";
import { dirname, resolve, join, relative, isAbsolute } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import process from "node:process";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const binary = resolve(repo, "build/account_sandbox/Release/account_sandbox_node_matrix_case.exe");
const node = process.execPath;
const timeout = Number(process.argv.find(x => x.startsWith("--timeout-ms="))?.split("=")[1] ?? 300000);
const jobs = Number(process.argv.find(x => x.startsWith("--jobs="))?.split("=")[1] ?? 1);
const tempRoot = resolve(process.argv.find(x => x.startsWith("--temp-root="))?.slice("--temp-root=".length) ?? tmpdir());
if (!Number.isInteger(timeout) || timeout < 1 || timeout > 300000 || !Number.isInteger(jobs) || jobs < 1 || jobs > 8)
  throw Error("Use --timeout-ms=1..300000 and --jobs=1..8");
await stat(binary);
// Codex MXC probes CreateProcessSecurityEnvironment + startup attributes
// directly. Do not infer usability from TokenIsAppContainer or OS version.
let probe;
try {
  const output = execFileSync(binary, ["--probe-psec", repo], {
    cwd: repo, encoding: "utf8", windowsHide: true
  });
  probe = JSON.parse(output.trim());
} catch (error) {
  const output = String(error.stdout ?? "").trim();
  try { probe = JSON.parse(output); }
  catch { probe = { status: "PSEC_UNAVAILABLE", message: String(error.message) }; }
}
if (probe.status !== "PSEC_AVAILABLE") {
  console.error("MATRIX_BLOCKED", JSON.stringify(probe));
  process.exit(2);
}
await stat(tempRoot);
function contains(outer, inner) {
  const path = relative(outer, inner);
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}
if (contains(repo, tempRoot) || contains(tempRoot, repo)) {
  throw Error("Native matrix scratch root must be outside repository to compare " +
    "read-only versus writable repository rights; set --temp-root to an independent directory.");
}
const directory = join(repo, "build", "account_sandbox_node_matrix",
  new Date().toISOString().replace(/[:.]/g, "-"));
await mkdir(directory, { recursive: true });

const cases = [];
for (const fs of ["rw", "ro"])
  for (const network of ["none", "internet_client"])
    for (const host_loopback of [false, true])
      cases.push({ fs, network, host_loopback, id: [fs, network, host_loopback ? "loopback" : "no-loopback"].join("_") });

async function runCase(spec) {
  const startedAt = new Date();
  const workspace = join(tempRoot, "hh_node_matrix_" + directory.split(/[\\/]/).at(-1), spec.id);
  await mkdir(workspace, { recursive: true });
  const logfile = join(directory, spec.id + ".log");
  const metadata = join(directory, spec.id + ".json");
  console.log("START", spec.id, startedAt.toISOString());
  const args = [repo, node, spec.fs, spec.network, spec.host_loopback ? "1" : "0", logfile, String(timeout), workspace];
  const child = spawn(binary, args, { cwd: repo, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "", timedOut = false;
  const chunksLimit = 256 * 1024;
  child.stdout.on("data", d => { stdout = (stdout + d).slice(-chunksLimit); });
  child.stderr.on("data", d => { stderr = (stderr + d).slice(-chunksLimit); });
  const expiry = setTimeout(() => {
    timedOut = true;
    // The sandbox native launch owns a kill-on-close Job Object for its Node descendants.
    child.kill();
  }, timeout);
  const finish = await new Promise(done => {
    child.once("error", error => done({ error: String(error) }));
    child.once("close", (code, signal) => done({ code, signal }));
  });
  clearTimeout(expiry);
  const elapsedMs = Date.now() - startedAt.getTime();
  const lastJson = stdout.split(/\r?\n/).reverse().find(s => s.trim().startsWith("{"));
  let report = null;
  try { if (lastJson) report = JSON.parse(lastJson); } catch {}
  let outputBytes = 0, passedLines = 0, failedLines = 0;
  try {
    // A 300-second hard kill prevents the C++ helper from copying its output.
    // Read the native inherited stdout file directly so partial test results survive.
    const rawOutput = join(workspace, "sandbox_output.txt");
    let output;
    try { output = await readFile(rawOutput); }
    catch { output = await readFile(logfile); }
    if (timedOut) await writeFile(logfile, output);
    outputBytes = output.length;
    const text = output.toString("utf8");
    passedLines = (text.match(/(?:^|\n)(?:✔|ok \d+)/g) ?? []).length;
    failedLines = (text.match(/(?:^|\n)(?:✖|not ok \d+)/g) ?? []).length;
  } catch {}
  const status = timedOut || report?.status === "HANG"
    ? "HANG" : report?.status ?? (finish.error ? "RUNNER_ERROR" : "RUNNER_EXIT_NO_REPORT");
  const result = { ...spec, workspace, status, elapsedMs, outputBytes, passedLines, failedLines,
    report, launcher: finish, stderr, startedAt: startedAt.toISOString(), logfile,
    nodeStartedConfirmed: report?.started === true || outputBytes > 0 };
  await writeFile(metadata, JSON.stringify(result, null, 2));
  console.log("DONE", spec.id, status, "elapsed_ms=" + elapsedMs,
    "bytes=" + outputBytes, "pass_lines=" + passedLines, "fail_lines=" + failedLines);
  return result;
}

const results = [];
let next = 0;
await Promise.all(Array.from({ length: Math.min(jobs, cases.length) }, async () => {
  while (next < cases.length) {
    const spec = cases[next++];
    results.push(await runCase(spec));
  }
}));
results.sort((a, b) => cases.findIndex(x => x.id === a.id) - cases.findIndex(x => x.id === b.id));
const counts = Object.fromEntries(["PASS", "TEST_FAIL", "HANG", "LAUNCH_ERROR", "RUNNER_ERROR", "RUNNER_EXIT_NO_REPORT"]
  .map(k => [k, results.filter(x => x.status === k).length]));
const summary = { generatedAt: new Date().toISOString(), command:
  "node --test plugins/codex_gateway/tests/*.test.mjs",
  runner: "account_sandbox::run_native", filesystem_scope: "repository", scratch_root: tempRoot,
  timeout_ms: timeout, jobs, directory, counts, results };
await writeFile(join(directory, "summary.json"), JSON.stringify(summary, null, 2));
console.log("MATRIX_SUMMARY", JSON.stringify({ counts, directory }));
if (results.every(x => x.status === "HANG"))
  console.log("DIAGNOSIS: ALL_CASES_HANG regardless of filesystem/network/host-loopback permissions.");
process.exitCode = results.every(x => x.status === "PASS") ? 0 : 1;
