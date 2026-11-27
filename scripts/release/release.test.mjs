import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { audit, sourceRoot, requiredFiles } from "./audit.mjs";
import { include as includeReleaseEntry } from "./stage.mjs";
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, copyFileSync, cpSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
const require = createRequire(import.meta.url);
const { prepareUserState } = require("./first-run.cjs");

test("current build has the declared artifact set", () => {
  const result = audit();
  assert.equal(result.ok, true, result.errors.join("\n"));
});

test("bootstrap uses per-user state instead of bundled developer databases", () => {
  const bootstrap = readFileSync(resolve(sourceRoot, "scripts/release/bootstrap.cjs"), "utf8");
  const setup = readFileSync(resolve(sourceRoot, "scripts/release/first-run.cjs"), "utf8");
  assert.match(bootstrap, /LOCALAPPDATA/);
  assert.doesNotMatch(setup, /--db-root/,
    "Installed Session Backend database location comes from conversation.toml via the release bootstrap");
  assert.match(setup, /conversation\.toml/);
  assert.match(setup, /--mcp-config/);
  assert.match(bootstrap, /HH_EXECUTABLE_DIR/);
  assert.doesNotMatch(bootstrap, /HH_DESKTOP_BUN|bun\.exe/,
    "Electron portable bootstrap must never provide a Bun runtime");
  assert.doesNotMatch(bootstrap + setup, /D:\/hhdatabase|D:\/homegrowh_harness/i);
});

test("staging contains only explicit app directories and never copies personal config", () => {
  const text = readFileSync(resolve(sourceRoot, "scripts/release/stage.mjs"), "utf8");
  assert.match(text, /appPackages/);
  assert.match(text, /Personal development configuration leaked/);
  assert.match(text, /Previous incomplete stage exists/);
  assert.match(text, /Release already exists/);
  assert.doesNotMatch(text, /copyAllowed\("configs\/mcp.toml"\)/);
  assert.doesNotMatch(text, /copyAllowed\("configs\/settings.toml"\)/);
  assert.match(text, /lib\/parse-token\/dist/);
  assert.match(text, /node_modules\/@hh\/parse-token\/dist/);
  assert.doesNotMatch(text, /bun\.exe|HH_RELEASE_BUN/,
    "the portable distribution must use Electron Node, not bundle Bun");
  assert.match(text, /resolve\(validation\.nativeBin, "job_owner\.exe"\)/);
  assert.doesNotMatch(text, /Debug\/job_owner\.exe/);
});

test("release permits only explicit built parser rules, never credential or source token documents", () => {
  for (const path of [
    "lib/parse-token/dist/token.json",
    "plugins/chat-workspace/node_modules/@hh/parse-token/dist/token.json",
  ]) assert.equal(includeReleaseEntry("token.json", "modules", resolve(sourceRoot, path)), true, path);
  for (const path of [
    "configs/token.json", "lib/parse-token/src/token.json",
    "package/chat-workspace/lib/parse_token/src/token.json",
    "plugins/other/node_modules/@hh/parse-token/dist/token.json",
    "plugins/chat-workspace/node_modules/other/dist/token.json",
    "plugins/chat-workspace/node_modules/@hh/parse-token/token.json",
    "../outside/lib/parse-token/dist/token.json",
  ]) assert.equal(includeReleaseEntry("token.json", "modules", resolve(sourceRoot, path)), false, path);
  assert.equal(includeReleaseEntry("token.json", "modules"), false);
  for (const name of ["credentials.json", "secrets.json", "auth.json", ".env", "private.key"])
    assert.equal(includeReleaseEntry(name, "modules", resolve(sourceRoot, "lib/parse-token/dist", name)), false, name);
  for (const path of ["package.json", "dist/parse_token.public.js", "dist/parse_token.public.d.ts", "dist/token.json"])
    assert.ok(requiredFiles.includes(`lib/parse-token/${path}`), path);
});

test("portable backend resolves the public parser rules from the staged root artifact without source", () => {
  const temp = mkdtempSync(join(tmpdir(), "hh-release-parser-"));
  try {
    const installed = join(temp, "node_modules/@hh/parse-token");
    const backend = join(temp, "plugins/chat-workspace/dist/backend");
    mkdirSync(installed, { recursive: true });
    mkdirSync(backend, { recursive: true });
    copyFileSync(resolve(sourceRoot, "lib/parse-token/package.json"), join(installed, "package.json"));
    cpSync(resolve(sourceRoot, "lib/parse-token/dist"), join(installed, "dist"), { recursive: true });
    writeFileSync(join(backend, "consumer.mjs"), `
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createTokenDeltaParser } from "@hh/parse-token";
const rules = new URL(import.meta.resolve("@hh/parse-token/token.json"));
const parser = createTokenDeltaParser(JSON.parse(readFileSync(rules, "utf8")));
assert.deepEqual(parser.parse("openai", "responses", { type: "response.output_text.delta", delta: "portable", output_index: 3 }),
  [{ channel: "content", text: "portable", scope: "3" }]);
console.log("portable-parser-ok");
`);
    const result = spawnSync(process.execPath, [join(backend, "consumer.mjs")], {
      cwd: temp, encoding: "utf8", windowsHide: true, env: { ...process.env, NODE_PATH: "" },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /portable-parser-ok/);
    assert.equal(existsSync(join(installed, "src")), false);
    assert.equal(existsSync(join(installed, "node_modules")), false);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test("portable tool-status uses only its staged public artifact, without application error packages", () => {
  const temp = mkdtempSync(join(tmpdir(), "hh-release-tool-status-"));
  try {
    const installed = join(temp, "node_modules/@hh/tool-status");
    const backend = join(temp, "plugins/chat-workspace/dist/backend");
    mkdirSync(installed, { recursive: true });
    mkdirSync(backend, { recursive: true });
    copyFileSync(resolve(sourceRoot, "lib/tool-status/package.json"), join(installed, "package.json"));
    cpSync(resolve(sourceRoot, "lib/tool-status/dist"), join(installed, "dist"), { recursive: true });
    for (const path of ["package.json", "dist/tool_status.public.js", "dist/tool_status.public.d.ts", "dist/json_failure.js", "dist/json_failure.d.ts", "dist/tool_status.json"])
      assert.ok(requiredFiles.includes(`lib/tool-status/${path}`), path);
    assert.equal(includeReleaseEntry("tool_status.json", "modules", resolve(sourceRoot, "lib/tool-status/dist/tool_status.json")), true);
    writeFileSync(join(backend, "consumer.mjs"), `
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createToolStatusParser } from "@hh/tool-status";
const parser = createToolStatusParser(JSON.parse(readFileSync(new URL(import.meta.resolve("@hh/tool-status/tool_status.json")), "utf8")));
assert.equal(parser.project("read", { reads: [{ filePath: "a.ts" }] }).renderer, "read");
assert.throws(() => createToolStatusParser({ toJSON() { throw new TypeError("root"); } }), error => error.causes[0].message === "root");
console.log("portable-tool-status-ok");
`);
    const result = spawnSync(process.execPath, [join(backend, "consumer.mjs")], {
      cwd: temp, encoding: "utf8", windowsHide: true, env: { ...process.env, NODE_PATH: "" },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /portable-tool-status-ok/);
    assert.equal(existsSync(join(installed, "src")), false);
    assert.equal(existsSync(join(installed, "node_modules")), false);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test("first run relocates native paths and subsequent launch preserves user model/MCP settings", () => {
  const temp = mkdtempSync(join(tmpdir(), "hh-release-config-"));
  try {
    const appRoot = join(temp, "app"), runtimeRoot = join(temp, "runtime");
    const stateRoot = join(temp, "state");
    mkdirSync(join(runtimeRoot, "configs"), { recursive: true });
    mkdirSync(join(appRoot, "configs"), { recursive: true });
    writeFileSync(join(appRoot, "COMPACTION.md"), "Test compaction");
    writeFileSync(join(appRoot, "configs", "providers.toml"),
      '[[provider]]\nid = "openai"\ntransport = "http_sse"\n');
    writeFileSync(join(runtimeRoot, "configs", "runtimev2.toml"),
      `version = 2\n[permissions]\nread_execute_roots = [${JSON.stringify(join(temp, "nonexistent-drive"))}]\n[runtime]\ntool_host = { path = '../bin/tool_runtime_tools/tool.js' }\n`);
    const first = prepareUserState({ appRoot, runtimeRoot, stateRoot });
    const native = readFileSync(join(stateRoot, "config", "runtimev2.toml"), "utf8");
    assert.match(native, /runtime\/bin\/tool_runtime_tools\/tool\.js/);
    assert.doesNotMatch(native, /nonexistent-drive/);
    assert.ok(!first.args.includes("--db-root"));
    const conversation = join(stateRoot, "config", "conversation.toml");
    assert.equal(parse(readFileSync(conversation, "utf8")).storage.conversation_db_directory,
      join(stateRoot, "data").replaceAll("\\", "/"));
    const settings = join(stateRoot, "config", "settings.toml");
    const providers = join(stateRoot, "config", "providers.toml");
    const mcp = join(stateRoot, "config", "mcp.toml");
    assert.match(readFileSync(settings, "utf8"), /provider_id = "openai"/);
    assert.match(readFileSync(settings, "utf8"), /protocol_id = "openai_responses"/);
    assert.match(readFileSync(providers, "utf8"), /transport = "http_sse"/);
    writeFileSync(settings, "custom model config\n");
    writeFileSync(providers, "custom provider transport\n");
    writeFileSync(mcp, "custom MCP config\n");
    prepareUserState({ appRoot, runtimeRoot, stateRoot });
    assert.equal(parse(readFileSync(conversation, "utf8")).storage.conversation_db_directory,
      join(stateRoot, "data").replaceAll("\\", "/"));
    assert.equal(readFileSync(settings, "utf8"), "custom model config\n");
    assert.equal(readFileSync(providers, "utf8"), "custom provider transport\n");
    assert.equal(readFileSync(mcp, "utf8"), "custom MCP config\n");
    assert.ok(existsSync(join(stateRoot, "workspace")));
    const extensionState = join(stateRoot, "profile", "extensions-installed.json");
    assert.equal(existsSync(extensionState), false, "Installer must not create a second extension registry");
    writeFileSync(extensionState, JSON.stringify({ version: 1, installed: [] }));
    prepareUserState({ appRoot, runtimeRoot, stateRoot });
    assert.deepEqual(JSON.parse(readFileSync(extensionState, "utf8")).installed, []);
    assert.equal(readFileSync(mcp, "utf8"), "custom MCP config\n");
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test("Setup keeps application and configs at the selected path, deploying only runtime payload to local data", () => {
  const { installConfiguration } = require("./install-config.cjs");
  const temp = mkdtempSync(join(tmpdir(), "hh-split-install-"));
  try {
    const appRoot = join(temp, "selected install", "app", "resources", "app");
    const runtimeRoot = join(appRoot, "..", "runtime");
    const stateRoot = join(temp, "local app data", "Homegrowh Harness");
    const config = join(appRoot, "configs");
    const databaseRoot = join(temp, "selected database");
    const workspaceDatabaseRoot = join(temp, "selected workspace database");
    mkdirSync(config, { recursive: true });
    mkdirSync(join(runtimeRoot, "configs"), { recursive: true });
    mkdirSync(join(runtimeRoot, "bin"), { recursive: true });
    writeFileSync(join(runtimeRoot, "bin", "homegrowth_harness.exe"), "runtime v1");
    writeFileSync(join(runtimeRoot, "configs", "runtimev2.toml"),
      "version = 2\n[runtime]\nterminal_runtime_executable = { path = '../bin/homegrowth_harness.exe', arguments = ['--', 'terminal_runtime_v2'] }\n");
    writeFileSync(join(config, "extension.toml"), 'version = 1\nextension = []\n');
    writeFileSync(join(config, "providers.toml"), "# providers\n");
    writeFileSync(join(appRoot, "COMPACTION.md"), "compaction");
    const result = installConfiguration({ appRoot, runtimeRoot, stateRoot, databaseRoot, workspaceDatabaseRoot });
    const runtime = parse(readFileSync(join(config, "runtimev2.toml"), "utf8"));
    const expectedBin = join(stateRoot, "runtime", "bin");
    assert.equal(result.bin, expectedBin);
    assert.equal(runtime.runtime.terminal_runtime_executable.path,
      join(expectedBin, "homegrowth_harness.exe").replaceAll("\\", "/"));
    assert.equal(result.args[result.args.indexOf("--runtime-config") + 1], join(config, "runtimev2.toml"));
    assert.equal(existsSync(join(stateRoot, "config")), false);
    assert.equal(existsSync(join(stateRoot, "runtime", "configs")), false);
    assert.equal(readFileSync(join(expectedBin, "homegrowth_harness.exe"), "utf8"), "runtime v1");
    assert.equal(JSON.parse(readFileSync(join(appRoot, "installed-runtime.json"), "utf8")).runtimeRoot,
      join(stateRoot, "runtime"));
    const conversation = readFileSync(join(config, "conversation.toml"), "utf8");
    assert.equal(parse(conversation).storage.conversation_db_directory,
      databaseRoot.replaceAll("\\", "/"));
    assert.ok(existsSync(databaseRoot));
    const workspaceFile = join(config, "chat-workspace.toml");
    const workspaceSelection = readFileSync(workspaceFile, "utf8");
    assert.equal(parse(workspaceSelection).storage.workspace_db_directory, workspaceDatabaseRoot.replaceAll("\\", "/"));
    assert.ok(existsSync(workspaceDatabaseRoot));
    writeFileSync(join(workspaceDatabaseRoot, "keep-metadata"), "unchanged");
    writeFileSync(join(config, "settings.toml"), "custom model\n");
    writeFileSync(join(runtimeRoot, "bin", "homegrowth_harness.exe"), "runtime v2");
    installConfiguration({ appRoot, runtimeRoot, stateRoot });
    assert.equal(readFileSync(join(config, "conversation.toml"), "utf8"), conversation);
    assert.equal(readFileSync(workspaceFile, "utf8"), workspaceSelection);
    assert.equal(readFileSync(join(workspaceDatabaseRoot, "keep-metadata"), "utf8"), "unchanged");
    assert.equal(readFileSync(join(config, "settings.toml"), "utf8"), "custom model\n");
    assert.equal(readFileSync(join(expectedBin, "homegrowth_harness.exe"), "utf8"), "runtime v2");
    // The extracted portable template uses an empty locator. A direct first
    // launch must initialize only that placeholder, never a chosen database.
    writeFileSync(join(config, "conversation.toml"),
      '[storage]\nconversation_db_directory = ""\n');
    prepareUserState({ appRoot, runtimeRoot, stateRoot, configRoot: config });
    assert.equal(parse(readFileSync(join(config, "conversation.toml"), "utf8"))
      .storage.conversation_db_directory, join(stateRoot, "data").replaceAll("\\", "/"));
    writeFileSync(join(config, "conversation.toml"), conversation);
    prepareUserState({ appRoot, runtimeRoot, stateRoot, configRoot: config });
    assert.equal(readFileSync(join(config, "conversation.toml"), "utf8"), conversation);
    assert.equal(readFileSync(workspaceFile, "utf8"), workspaceSelection);
    // Upgrading a pre-selection release must retain its effective old metadata directory.
    writeFileSync(workspaceFile, '[storage]\nworkspace_db_directory = "../data/chat-workspace"\n');
    prepareUserState({ appRoot, runtimeRoot, stateRoot, configRoot: config });
    assert.equal(parse(readFileSync(workspaceFile, "utf8")).storage.workspace_db_directory,
      join(stateRoot, "data", "chat-workspace").replaceAll("\\", "/"));
    assert.throws(() => prepareUserState({ appRoot, runtimeRoot, stateRoot, configRoot: config, workspaceDatabaseRoot: databaseRoot }), /different database directories/);
    writeFileSync(join(config, "settings.toml"),
      "# User model settings are seeded under LOCALAPPDATA.\n");
    prepareUserState({ appRoot, runtimeRoot, stateRoot, configRoot: config });
    assert.match(readFileSync(join(config, "settings.toml"), "utf8"), /\[\[model\]\]/);
    writeFileSync(join(config, "settings.toml"), "custom model settings\n");
    prepareUserState({ appRoot, runtimeRoot, stateRoot, configRoot: config });
    assert.equal(readFileSync(join(config, "settings.toml"), "utf8"), "custom model settings\n");
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test("NSIS provides a directory page with safe per-user installation lifecycle", () => {
  const nsis = readFileSync(resolve(sourceRoot, "scripts/release/installer.nsi"), "utf8");
  assert.match(nsis, /!insertmacro MUI_PAGE_DIRECTORY/);
  assert.match(nsis, /Page custom DatabasePageCreate DatabasePageLeave/);
  assert.match(nsis, /MUI_HEADER_TEXT "Session Backend - Database"/);
  assert.match(nsis, /Session Backend DB directory:/);
  assert.match(nsis, /Catalog file: \$DBDir\\catalog\.sqlite/);
  assert.match(nsis, /NSD_OnChange\} \$DBField DatabasePathChanged/);
  assert.match(nsis, /Page custom WorkspaceDatabasePageCreate WorkspaceDatabasePageLeave/);
  assert.match(nsis, /MUI_HEADER_TEXT "Workspace Backend - Database"/);
  assert.match(nsis, /Workspace file: \$WorkspaceDBDir\\workspace\.sqlite/);
  assert.match(nsis, /\/WORKSPACEDBDIR=/);
  assert.match(nsis, /Call ValidateWorkspaceDatabaseDirectory/);
  assert.match(nsis, /install-config\.cjs[^\r\n]*"\$DBDir" "\$WorkspaceDBDir"/);
  assert.match(nsis, /NSD_CreateDirRequest/);
  assert.match(nsis, /NSD_CreateBrowseButton/);
  // conversation.toml persists paths as D:/folder; Browse returns D:\\folder.
  // Both must go through the same Win32 canonicalization and safety checks.
  const databaseValidation = nsis.split("Function ValidateDatabaseDirectory")[1]
    ?.split("FunctionEnd")[0] ?? "";
  assert.match(databaseValidation, /StrCmp "\$1" ":\\" databaseDrivePath/);
  assert.match(databaseValidation, /StrCmp "\$1" ":\/" databaseDrivePath invalidDatabase/);
  assert.match(databaseValidation, /kernel32::GetFullPathNameW/);
  assert.match(nsis, /install-config\.cjs/);
  assert.match(nsis, /updateRuntime:/, "updates must deploy the external runtime too");
  // The bundled Node binary is a console executable. ExecWait launches a
  // visible Windows Terminal, so both fresh installs and updates must use
  // the no-console NSIS plugin while preserving the child's exit code.
  const hiddenConfigRuns = nsis.match(/^\s*nsExec::Exec '[^\r\n]*install-config\.cjs[^\r\n]*'\s*$/gm) ?? [];
  assert.equal(hiddenConfigRuns.length, 2, "fresh install and update run config without a console");
  assert.doesNotMatch(nsis, /ExecWait[^\r\n]*install-config\.cjs/);
  assert.match(nsis, /nsExec::Exec[^\r\n]*install-config\.cjs[^\r\n]*\r?\n\s*Pop \$1\r?\n\s*StrCmp \$1 0 configReady installFailed/);
  assert.ok(nsis.includes('"$LOCALAPPDATA\\Homegrowh Harness"'));
  assert.ok(nsis.includes('CopyFiles /SILENT "$PLUGINSDIR\\saved-configs\\*.*" "$INSTDIR\\app\\resources\\app\\configs"'),
    "updates must restore config files at the selected installation");
  assert.match(nsis, /MUI_PAGE_CUSTOMFUNCTION_LEAVE DirectoryPageLeave/);
  assert.match(nsis, /InstallDirRegKey HKCU/);
  assert.match(nsis, /InstallDir.*Homegrowh Harness Preview/);
  assert.match(nsis, /SetOutPath "\$INSTDIR\\app"/);
  assert.match(nsis, /WriteRegStr HKCU.*"InstallLocation" "\$INSTDIR"/);
  assert.match(nsis, /Function un\.onInit/);
  assert.match(nsis, /HH_MARKER_TEXT/);
  assert.match(nsis, /RMDir \/r "\$INSTDIR\\app"/);
  assert.doesNotMatch(nsis, /RMDir \/r "\$INSTDIR"/);
  assert.match(nsis, /Call ValidateInstallDirectory/g);
  assert.match(nsis, /kernel32::GetFullPathNameW/, "new nested install paths must not require an existing directory");
  assert.match(nsis, /HH_MAX_INSTALLDIR/, "reject overlong install destinations before extraction");
  assert.match(nsis, /MUI_FINISHPAGE_RUN/);
  assert.match(nsis, /QuietUninstallString/);
});
