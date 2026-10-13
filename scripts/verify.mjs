import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const compiler = path.join(root, "host", "cli", "node_modules", "typescript", "bin", "tsc");
const profile = process.argv[2] ?? "quick";
const profiles = ["quick", "semantic", "full", "native"];
if (!profiles.includes(profile)) {
  console.error("Usage: node scripts/verify.mjs <quick|semantic|full|native>");
  process.exit(2);
}

const jobs = [
  ["Legacy lib boundaries", "node", ["scripts/architecture/check_lib_boundaries.mjs"]],
  ["Ownership / CMake dependencies", "node", ["scripts/architecture/check_ownership.mjs"]],
  ["Plugin contracts", "node", ["scripts/contracts/check_manifests.mjs"]],
  ["Config invariants", "node", ["scripts/contracts/check_config.mjs"]],
  ["Secret scan", "node", ["scripts/quality/check_secrets.mjs"]],
  ["Oxlint syntax regression gate", "node", ["scripts/quality/lint_ts.mjs", "syntax"]],
  ["Guardrail regression tests", "node", ["--test", "scripts/verification/test/*.test.mjs"]],
];
if (profile === "full" || profile === "semantic") {
  jobs.push(
    ["Oxlint TypeScript type-aware gate", "node", ["scripts/quality/lint_ts.mjs", "gate"]],
    ["Host CLI production types", "node", [compiler, "--noEmit", "-p", "tsconfig.production.json"], "host/cli"],
    ["TUI TypeScript", "node", [compiler, "--noEmit", "-p", "tsconfig.json"], "plugins/tui"],
    ["Session API TypeScript", "node", [compiler, "--noEmit", "-p", "tsconfig.json"], "plugins/session-api"],
    ["Database plugin TypeScript", "node", [compiler, "--noEmit", "-p", "tsconfig.json"], "plugins/database"],
    ["IPC client contract tests", "npm", ["test"], "lib/ipc-client"],
    ["Plugin loader contract tests", "npm", ["test"], "package/plugin_loader"],
    ...(profile === "full"
      ? [["Session API contract tests", "npm", ["test"], "plugins/session-api"]]
      : [["Session API static and event contracts", "node",
        ["--test", "test/static-config.test.mjs", "test/events.test.mjs"], "plugins/session-api"]]),
    ["Database contract tests", "npm", ["test"], "plugins/database"],
    ...(profile === "full"
      ? [["Tool runtime TypeScript tests", "npm", ["test"], "package/tools"]]
      : []),
    // All maintained Host tests use current public boundaries. Do not silently
    // omit new test files by pinning a hand-picked subset for semantic CI.
    ["Host regression tests", "bun", ["test", "--preload", "@opentui/solid/preload", "test"], "host/cli"],
    ["TUI regression tests", "bun", ["test", "--preload", "@opentui/solid/preload", "test"], "plugins/tui"],
  );
}
if (profile === "native") {
  jobs.splice(0, jobs.length, ["Native contract tests (existing build tree)", "ctest", [
    "--test-dir", "build", "-C", "Release", "--output-on-failure", "--timeout", "120",
    "-E", "(bench|stress|interference_rejection_rate|nowatcher)",
  ]]);
}

let failures = 0;
for (const [name, executable, args, cwd = "."] of jobs) {
  console.log(`\n=== ${name} ===`);
  // Each test is a real executable with an exit code. Never silently ignore failures.
  const result = spawnSync(executable, args, { cwd: path.join(root, cwd),
    stdio: "inherit", shell: process.platform === "win32" && executable === "npm", windowsHide: true });
  if (result.error) console.error(`${name}: ${result.error.message}`);
  if (result.status !== 0) {
    failures++;
    console.error(`FAIL: ${name} (exit ${result.status ?? "unknown"})`);
  } else {
    console.log(`PASS: ${name}`);
  }
}
console.log(`\nVerification ${profile}: ${jobs.length - failures}/${jobs.length} checks passed`);
if (failures) process.exitCode = 1;
