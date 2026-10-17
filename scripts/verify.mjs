import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
// A verifier must not depend on another package's TypeScript installation.
// In particular, the removed Host V1 tree is not a compiler/toolchain owner.
const compilerFor = (owner) => path.join(root, owner, "node_modules", "typescript", "bin", "tsc");
const profile = process.argv[2] ?? "quick";
const profiles = ["quick", "semantic", "full", "native"];
if (!profiles.includes(profile)) {
  console.error("Usage: node scripts/verify.mjs <quick|semantic|full|native>");
  process.exit(2);
}

const jobs = [
  ["Cross-library boundaries", "node", ["scripts/architecture/check_lib_boundaries.mjs"]],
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
    ["Host CLI V2 production types", "node", [compilerFor("host/cliV2"), "--noEmit", "-p", "tsconfig.production.json"], "host/cliV2"],
    ["TUI TypeScript", "node", [compilerFor("plugins/tui"), "--noEmit", "-p", "tsconfig.json"], "plugins/tui"],
    ["Session API V2 TypeScript", "node", [compilerFor("plugins/session-api-v2"), "--noEmit", "-p", "tsconfig.json"], "plugins/session-api-v2"],
    ["Database plugin TypeScript", "node", [compilerFor("plugins/database"), "--noEmit", "-p", "tsconfig.json"], "plugins/database"],
    ["Plugin loader contract tests", "npm", ["test"], "package/plugin"],
    // The V1 static-config/events tests were removed with plugins/session-api.
    // V2's fake-transport peer tests exercise the current IPC ownership without
    // requiring a native executable. Native handoff belongs to native tests.
    ["Session API V2 build", "npm", ["run", "build"], "plugins/session-api-v2"],
    ["Session API V2 peer contracts", "node", ["--test", "tests/runtime-peer.test.mjs"], "plugins/session-api-v2"],
    ["Database contract tests", "npm", ["test"], "plugins/database"],
    ...(profile === "full"
      ? [["Tool runtime TypeScript tests", "npm", ["test"], "package/tools"]]
      : []),
    // All maintained Host V2 tests use current public boundaries. Do not silently
    // omit new test files by pinning a hand-picked subset for semantic CI.
    ["Host CLI V2 regression tests", "bun", ["test", "--preload", "@opentui/solid/preload", "test"], "host/cliV2"],
    // Each TUI test file may own a CliRenderer bound to process.stdin.
    // Isolate files in one worker process at a time; otherwise unrelated
    // renderers collide on the same stdin before tests can run.
    ["TUI regression tests", "bun", ["test", "--parallel=1", "--preload", "@opentui/solid/preload", "test"], "plugins/tui"],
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
