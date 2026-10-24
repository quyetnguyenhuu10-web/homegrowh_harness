import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const runner = join(root, "node_modules", "oxlint", "bin", "oxlint");
const debtPath = join(root, "scripts", "quality", "lint-ts-debt.json");
const mode = process.argv[2] || "gate";
if (!["gate", "syntax", "audit", "update-baseline"].includes(mode)) {
  console.error("Usage: node scripts/quality/lint_ts.mjs [gate|syntax|audit|update-baseline]");
  process.exit(2);
}

const groups = [
  ["Host", "host/cli/src"],
  ["Host tests", "host/cli/test", false],
  ["Chat Workspace TUI", "plugins/chat-workspace/cli/tui/src"],
  ["Chat Workspace TUI tests", "plugins/chat-workspace/cli/tui/test", false],
  ["Chat Workspace CLI", "plugins/chat-workspace/cli/runtime/src"],
  ["Chat Workspace CLI tests", "plugins/chat-workspace/cli/runtime/test", false],
  ["MCP Workspace", "lib/mcp-workspace/src"],
  ["MCP Workspace tests", "lib/mcp-workspace/tests", false],
  ["Conversation Store", "lib/conversation-store/src"],
  ["Conversation Store tests", "lib/conversation-store/tests", false],
  ["Session Runtime library", "lib/session-runtime-v2/src"],
  ["Session Runtime library tests", "lib/session-runtime-v2/tests", false],
  ["Plugin loader", "package/plugin/src"],
  ["Plugin loader tests", "package/plugin/tests", false],
  ["Tools", "package/tools/src"],
  ["Tools tests", "package/tools/tests", false],
  ["Repo scripts", "scripts", false],
  ["Repo integration tests", "tests", false],
];

function fingerprint(diagnostic) {
  const actualName = diagnostic.filename.replaceAll("\\", "/");
  // Retain previously approved diagnostic identities after the directory move.
  const name = actualName.replace(/^package\/tools\//, "lib/tools/")
    .replace(/^plugins\/chat-workspace\/private\/database\//, "plugins/database/")
    .replace(/^plugins\/chat-workspace\/cli\/tui\//, "plugins/tui/")
    .replace(/^plugins\/chat-workspace\/cli\/runtime\//, "host/cliV2/");
  const file = resolve(root, actualName);
  const line = diagnostic.labels?.[0]?.span?.line;
  let sourceLine = "";
  if (Number.isInteger(line) && existsSync(file)) {
    sourceLine = readFileSync(file, "utf8").split(/\r?\n/)[line - 1]?.trim().replace(/\s+/g, " ") ?? "";
  }
  const key = [name, diagnostic.code, diagnostic.message, sourceLine];
  return createHash("sha256").update(JSON.stringify(key)).digest("hex").slice(0, 24);
}

const existing = existsSync(debtPath) ? JSON.parse(readFileSync(debtPath, "utf8")) : null;
if ((mode === "gate" || mode === "syntax") && (!existing || existing.version !== 1)) {
  console.error("Missing lint debt baseline. Run audit first, then explicitly approve an initial baseline.");
  process.exit(2);
}

const findings = [];
// Go type-aware analyzer can otherwise exhaust Windows commit memory on a
// monorepo. Keep independent project invocations bounded and sequential.
const env = { ...process.env, GOMAXPROCS: "2", GOMEMLIMIT: "768MiB", GOGC: "50" };
let infraFailures = 0;
for (const [name, target, typed = true] of groups) {
  const args = [runner, "-f", "json", "--threads", "1", "--no-error-on-unmatched-pattern"];
  if (typed && mode !== "syntax") args.push("--type-aware");
  args.push(target);
  const run = spawnSync(process.execPath, args, { cwd: root, encoding: "utf8", env,
    windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: 180_000 });
  if (run.error) console.error(`${name}: ${run.error.message}`);
  try {
    const report = JSON.parse(run.stdout);
    if (!Array.isArray(report.diagnostics)) throw new Error("diagnostics field missing");
    findings.push(...report.diagnostics);
    console.log(`${name}: ${report.diagnostics.length} findings`);
  } catch (err) {
    infraFailures++;
    console.error(`FAIL ${name}: Oxlint did not provide valid JSON (exit ${run.status}): ${err.message}`);
    console.error((run.stderr || "").slice(0, 600));
  }
}
if (infraFailures) {
  console.error(`FAIL: ${infraFailures} linter execution failure(s); no baseline modified.`);
  process.exit(1);
}

const results = new Map();
for (const entry of findings) {
  const id = fingerprint(entry);
  const value = results.get(id);
  if (value) value.count++;
  else results.set(id, { count: 1, path: entry.filename.replaceAll("\\", "/"),
    code: entry.code, severity: entry.severity, message: entry.message,
    line: entry.labels?.[0]?.span?.line ?? null });
}

if (mode === "update-baseline") {
  const entries = Object.fromEntries([...results].sort((a, b) => a[0].localeCompare(b[0])));
  mkdirSync(dirname(debtPath), { recursive: true });
  writeFileSync(debtPath, JSON.stringify({ version: 1, entries }, null, 2) + "\n");
  console.log(`Baseline updated explicitly: ${findings.length} current findings. Review this file before committing.`);
  process.exit(0);
}

if (mode === "audit") {
  for (const [, d] of results) console.log(`${d.path}:${d.line} ${d.severity} ${d.code}: ${d.message}`);
  console.log(`Strict lint audit: ${findings.length} diagnostics`);
  if (findings.length) process.exitCode = 1;
} else {
  const novel = [];
  let accepted = 0;
  for (const [id, current] of results) {
    const allowed = existing.entries[id]?.count || 0;
    accepted += Math.min(current.count, allowed);
    if (current.count > allowed) novel.push({ ...current, count: current.count - allowed });
  }
  for (const d of novel) console.error(`NEW ${d.path}:${d.line} [${d.code}] ${d.message} (x${d.count})`);
  console.log(`Type-aware lint: ${findings.length} findings; ${accepted} baseline debt; ${novel.reduce((a,b) => a + b.count,0)} new findings`);
  if (novel.length) process.exitCode = 1;
}
