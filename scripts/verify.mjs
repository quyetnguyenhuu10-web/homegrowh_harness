import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
// A verifier must not depend on another package's TypeScript installation.
// In particular, the removed Host V1 tree is not a compiler/toolchain owner.
const compilerFor = (owner) => path.join(root, owner, "node_modules", "typescript", "bin", "tsc");
const profile = process.argv[2] ?? "quick";
const profiles = ["source", "quick", "semantic", "full", "native"];
if (!profiles.includes(profile)) {
  console.error("Usage: node scripts/verify.mjs <source|quick|semantic|full|native>");
  process.exit(2);
}

// Source profile deliberately does not invoke the historical checkers below:
// those also inspect tests/build-system artifacts or execute regression suites.
const jobs = profile === "source" ? [
  ["Strict C++ / TypeScript production source boundaries", "node", ["scripts/architecture/check_source_boundaries.mjs"]],
] : [
  ["Browser TypeScript-only source", "node", ["plugins/browser/scripts/check-source.ts"]],
  ["Chat Workspace TypeScript-only source", "node", ["package/chat-workspace/scripts/check-source.ts"]],
  ["Chat UI SDK TypeScript-only source", "node", ["package/chat-ui-react/scripts/check-source.mjs"]],
  ["Chat Client SDK TypeScript-only source", "node", ["package/chat-client/scripts/check-source.mjs"]],
  ["Conversation Timeline SDK source boundary", "node", ["package/conversation-timeline/scripts/check-source.mjs"]],
  ["Native File Lock SDK source boundary", "node", ["package/native-file-lock/scripts/check-source.mjs"]],
  ["File Change Ledger SDK source boundary", "node", ["package/file-change-ledger/scripts/check-source.mjs"]],
  ["Chat Presentation Core SDK boundary", "node", ["package/chat-presentation-core/scripts/check-source.mjs"]],
  ["Composer Selection Core SDK boundary", "node", ["package/composer-selection-core/scripts/check-source.mjs"]],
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
    ["Chat Workspace CLI production types", "node", [compilerFor("plugins/chat-workspace/cli/runtime"), "--noEmit", "-p", "tsconfig.production.json"], "plugins/chat-workspace/cli/runtime"],
    ["Chat Workspace TUI TypeScript", "node", [compilerFor("plugins/chat-workspace/cli/tui"), "--noEmit", "-p", "tsconfig.json"], "plugins/chat-workspace/cli/tui"],
    ["Session Runtime V2 TypeScript", "npm", ["run", "typecheck"], "lib/session-runtime-v2"],
    ["Desktop protocol SDK declarations", "npm", ["run", "build"], "package/desktop_protocol"],
    ["File explorer icons SDK build", "npm", ["run", "build"], "package/file-explorer-icons"],
    ["Chat Presentation Core SDK types", "npm", ["run", "typecheck"], "package/chat-presentation-core"],
    ["Chat Presentation Core SDK build, contracts and packed consumer", "npm", ["test"], "package/chat-presentation-core"],
    ["Composer Selection Core SDK types", "npm", ["run", "typecheck"], "package/composer-selection-core"],
    ["Composer Selection Core SDK build, contracts and packed consumer", "npm", ["test"], "package/composer-selection-core"],
    ["Chat Client SDK build, contracts and packed consumer", "npm", ["test"], "package/chat-client"],
    ["Native File Lock SDK types", "npm", ["run", "typecheck"], "package/native-file-lock"],
    ["Native File Lock SDK build, contracts and packed consumer", "npm", ["test"], "package/native-file-lock"],
    ["Native File Lock Desktop/CLI owner contracts", "bun", ["test", "package/chat-workspace/tests/repository-read-race.test.ts", "plugins/chat-workspace/cli/runtime/test/file-lock.test.ts"]],
    ["File Change Ledger application contracts", "bun", ["test", "package/chat-workspace/tests/file-undo.test.ts", "package/chat-workspace/tests/file-changes-execute.test.ts", "package/chat-workspace/tests/file-changes-owner.test.ts"]],
    ["File Change Ledger SDK types", "npm", ["run", "typecheck"], "package/file-change-ledger"],
    ["File Change Ledger SDK build, contracts and packed consumer", "npm", ["test"], "package/file-change-ledger"],
    ["Conversation Timeline SDK types", "npm", ["run", "typecheck"], "package/conversation-timeline"],
    ["Conversation Timeline SDK build, contracts and packed consumer", "npm", ["test"], "package/conversation-timeline"],
    ["Chat UI React SDK build and packed consumer", "npm", ["test"], "package/chat-ui-react"],
    ["Parse Token SDK TypeScript", "npm", ["run", "typecheck"], "lib/parse-token"],
    ["Parse Token SDK build, contracts and packed consumer", "npm", ["test"], "lib/parse-token"],
    ["Tool Status SDK TypeScript", "npm", ["run", "typecheck"], "lib/tool-status"],
    ["Tool Status SDK build, contracts and packed consumer", "npm", ["test"], "lib/tool-status"],
    ["Tool Status / UI public contract", "npm", ["run", "test:tool-status-contract"], "package/chat-workspace"],
    ["Chat Workspace UI TypeScript", "npm", ["run", "typecheck"], "plugins/chat-workspace"],
    ["Chat Workspace backend TypeScript", "npm", ["run", "typecheck:backend"], "plugins/chat-workspace"],
    ["Chat Workspace package TypeScript (including workers)", "npm", ["run", "typecheck"], "package/chat-workspace"],
    ["Desktop shell TypeScript", "npm", ["run", "typecheck"], "host/desktop"],
    ["Conversation Store TypeScript", "node", [compilerFor("lib/conversation-store"), "--noEmit", "-p", "tsconfig.json"], "lib/conversation-store"],
    ["MCP Workspace TypeScript", "npm", ["run", "typecheck"], "lib/mcp-workspace"],
    ["MCP Workspace build", "npm", ["run", "build"], "lib/mcp-workspace"],
    ["MCP Workspace library contracts", "npm", ["run", "test:contracts"], "lib/mcp-workspace"],
    ["MCP Workspace composition boundary", "bun", ["test", "test/mcp-plugin-boundary.test.ts"], "plugins/chat-workspace"],
    ["Plugin loader contract tests", "npm", ["test"], "package/plugin"],
    // The V1 static-config/events tests were removed with plugins/session-api.
    // V2's fake-transport peer tests exercise the current IPC ownership without
    // requiring a native executable. Native handoff belongs to native tests.
    ["Session Runtime V2 build", "npm", ["run", "build"], "lib/session-runtime-v2"],
    ["Session Runtime V2 peer contracts", "node", ["--test", "tests/runtime-peer.test.mjs"], "lib/session-runtime-v2"],
    ["Session Runtime V2 library and history-policy contracts", "node", ["--test", "tests/service.test.mjs", "tests/history-policy.test.mjs"], "lib/session-runtime-v2"],
    ["Session Runtime V2 consumer boundaries and RPC", "bun", ["test", "test/session-runtime.test.ts", "test/session-runtime.native.test.ts"], "plugins/chat-workspace"],
    ["Conversation Store contract tests", "npm", ["test"], "lib/conversation-store"],
    ["Conversation Store consumer boundaries and RPC paging", "bun", ["test", "test/conversation-store.test.ts", "test/history-page-size.test.ts"], "plugins/chat-workspace"],
    ...(profile === "full"
      ? [["Tool runtime TypeScript tests", "npm", ["test"], "package/tools"]]
      : []),
    // All maintained Host V2 tests use current public boundaries. Do not silently
    // omit new test files by pinning a hand-picked subset for semantic CI.
    ["Chat Workspace CLI regression tests", "bun", ["test", "--preload", "@opentui/solid/preload", "test"], "plugins/chat-workspace/cli/runtime"],
    // Each TUI test file may own a CliRenderer bound to process.stdin.
    // Isolate files in one worker process at a time; otherwise unrelated
    // renderers collide on the same stdin before tests can run.
    ["Chat Workspace TUI regression tests", "bun", ["test", "--parallel=1", "--preload", "@opentui/solid/preload", "test"], "plugins/chat-workspace/cli/tui"],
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
