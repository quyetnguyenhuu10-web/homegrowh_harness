import test from "node:test";
import assert from "node:assert/strict";
import { resolve, join } from "node:path";
import { mkdtemp, writeFile, readFile, unlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { parseReleaseArgs, releasePlan, executeReleaseSteps, findVcRedist, acquireReleaseLock } from "./build-installer.mjs";

const root = resolve(import.meta.dirname, "../..");
const options = parseReleaseArgs(["--version", "1.0.3"]);
const plan = releasePlan({ ...options, root, npm: "npm-cli.js", node: "node.exe" });

test("release CLI requires safe, explicit Windows-compatible version", () => {
  assert.deepEqual(options, { version: "1.0.3", name: "internal-win-x64-1-0-3", plan: false, installDeps: false });
  assert.deepEqual(parseReleaseArgs(["1.0.3"]), options);
  for (const args of [[], ["--version"], ["--version", "../1.0.3"], ["--version", "65536.0.0"],
    ["--version", "1.0.3", "--publish"], ["--version", "1.0.3", "--version", "1.0.4"]])
    assert.throws(() => parseReleaseArgs(args));
  assert.equal(parseReleaseArgs(["--version", "1.0.3-rc.1", "--plan", "--install-deps"]).plan, true);
});

test("release uses independent VS2022 x64 native tree and all four Rust release owners", () => {
  const [configure, build, owner] = plan.steps;
  assert.ok(configure.args.includes("Visual Studio 17 2022"));
  assert.ok(configure.args.includes("x64"));
  assert.ok(configure.args.includes("-DHH_EXECUTABLE_DIR:PATH=" + plan.nativeBin));
  assert.ok(configure.args.includes("-DHH_STANDALONE_DEBUG_DIR:PATH=" + join(plan.build, "standalone")));
  assert.ok(configure.args.includes("-DHH_PACKAGE_RUNTIME_TOOLS=ON"));
  assert.ok(build.args.includes("Release"));
  assert.equal(owner.from, join(plan.build, "standalone/job_owner.exe"));
  assert.equal(owner.to, join(plan.nativeBin, "job_owner.exe"));
  const rust = plan.steps.filter(step => step.executable === "cargo");
  assert.deepEqual(rust.map(step => step.args[step.args.indexOf("--manifest-path") + 1]),
    ["session-backend", "workspace-backend", "host/runtime", "vendor-backend"].map(owner => join(root, owner, "Cargo.toml")));
  assert.ok(rust.every(step => step.args.includes("--locked") && step.args.includes("--release")));
  assert.equal(plan.installer, join(root, "build/release-dist/Homegrowth-Harness-Setup-1.0.3-win-x64.exe"));
  assert.equal(findVcRedist({ HH_RELEASE_VC_REDIST: root }), root);
});

test("build, typecheck, native smoke, audit, stage, boot and installer are ordered", () => {
  const labels = plan.steps.map(step => step.label);
  for (const label of ["host/desktop build:js", "plugins/native-mcp build", "plugins/terminal build",
    "workspace-frontend typecheck", "host/desktop typecheck", "Verify native protocol",
    "Audit release inputs", "Release regression tests"])
    assert.ok(labels.indexOf(label) >= 0 && labels.indexOf(label) < labels.indexOf("Stage offline distribution"));
  assert.deepEqual(labels.slice(-3), ["Stage offline distribution", "Boot packaged Desktop and backends", "Compile NSIS Setup and SHA-256"]);
  assert.equal(labels.some(label => /publish/i.test(label)), false);
});

test("a failed build cannot reach packaging, and child commands receive the isolated environment", async () => {
  const env = { HH_RELEASE_NATIVE_BIN: plan.nativeBin };
  const executed = [];
  await assert.rejects(executeReleaseSteps(plan, env, async (exe, args, cwd, childEnv) => {
    executed.push(exe);
    assert.equal(cwd, root);
    assert.equal(childEnv, env);
    if (exe === "cargo") throw Error("fixture compiler error");
  }, async (from, to) => {
    assert.equal(from, join(plan.build, "standalone/job_owner.exe"));
    assert.equal(to, join(plan.nativeBin, "job_owner.exe"));
    executed.push("copy");
  }), /Release stopped at: session-backend Rust Release/);
  assert.deepEqual(executed, ["cmake", "cmake", "copy", "cargo"]);
});

test("stale release lock is reclaimed, live lock is preserved, concurrent recovery cannot acquire twice", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hh-release-lock-"));
  const path = join(dir, "release.lock");
  const oldPid = process.pid === 20460 ? 20461 : 20460;
  const options = { alive: pid => pid !== oldPid, report: () => {} };
  try {
    await writeFile(path, String(oldPid) + "\n");
    const results = await Promise.allSettled([acquireReleaseLock(path, options), acquireReleaseLock(path, options)]);
    const winners = results.filter(result => result.status === "fulfilled");
    assert.equal(winners.length, 1);
    try {
      assert.equal((await readFile(path, "utf8")).trim(), String(process.pid));
      await assert.rejects(acquireReleaseLock(path, options), /Another release build/);
      assert.equal((await readFile(path, "utf8")).trim(), String(process.pid));
    } finally { await winners[0].value.close(); await unlink(path); }
    await writeFile(path, "");
    await assert.rejects(acquireReleaseLock(path, options), /no valid owner PID/);
    assert.equal(await readFile(path, "utf8"), "");
  } finally { await rm(dir, { recursive: true, force: true }); }
});
