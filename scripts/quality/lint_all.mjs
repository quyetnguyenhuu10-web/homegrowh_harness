import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const scope = process.argv[2] ?? "changed";
if (scope !== "changed" && scope !== "all") {
  console.error("Usage: node scripts/quality/lint_all.mjs <changed|all>");
  process.exit(2);
}

const checks = [
  ["TypeScript lint", "lint_ts.mjs", scope === "all" ? "audit" : "gate"],
  ["C++ Clang-Tidy", "cpp_tools.mjs", scope === "all" ? "tidy-all" : "tidy-changed"],
  ["C++ Clang-Format", "cpp_tools.mjs", scope === "all" ? "format-all" : "format-changed"],
];
let failed = 0;
for (const [name, script, mode] of checks) {
  console.log(`\n=== ${name} ===`);
  const run = spawnSync(process.execPath, [fileURLToPath(new URL(script, import.meta.url)), mode], {
    cwd: root, stdio: "inherit", windowsHide: true,
  });
  if (run.status !== 0) {
    failed++;
    console.error(`FAIL: ${name} (exit ${run.status ?? "unknown"})`);
  } else {
    console.log(`PASS: ${name}`);
  }
}
console.log(`Lint ${scope}: ${checks.length - failed}/${checks.length} groups passed`);
if (failed) process.exitCode = 1;
