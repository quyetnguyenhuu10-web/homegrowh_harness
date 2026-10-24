import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { audit, sourceRoot } from "./audit.mjs";
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  assert.match(setup, /--db-root/);
  assert.match(setup, /--mcp-config/);
  assert.match(bootstrap, /HH_EXECUTABLE_DIR/);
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
  assert.match(text, /package\/chat-workspace\/lib\/parse_token\/src\/token\.json/);
});

test("first run relocates native paths and subsequent launch preserves user model/MCP settings", () => {
  const temp = mkdtempSync(join(tmpdir(), "hh-release-config-"));
  try {
    const appRoot = join(temp, "app"), runtimeRoot = join(temp, "runtime");
    const stateRoot = join(temp, "state");
    mkdirSync(join(runtimeRoot, "configs"), { recursive: true });
    mkdirSync(appRoot, { recursive: true });
    writeFileSync(join(appRoot, "COMPACTION.md"), "Test compaction");
    writeFileSync(join(runtimeRoot, "configs", "runtimev2.toml"),
      "version = 2\n[runtime]\ntool_host = { path = '../bin/tool_runtime_tools/tool.js' }\n");
    const first = prepareUserState({ appRoot, runtimeRoot, stateRoot });
    const native = readFileSync(join(stateRoot, "config", "runtimev2.toml"), "utf8");
    assert.match(native, /runtime\/bin\/tool_runtime_tools\/tool\.js/);
    assert.ok(first.args.includes("--db-root"));
    const settings = join(stateRoot, "config", "settings.toml");
    const mcp = join(stateRoot, "config", "mcp.toml");
    writeFileSync(settings, "custom model config\n");
    writeFileSync(mcp, "custom MCP config\n");
    prepareUserState({ appRoot, runtimeRoot, stateRoot });
    assert.equal(readFileSync(settings, "utf8"), "custom model config\n");
    assert.equal(readFileSync(mcp, "utf8"), "custom MCP config\n");
    assert.ok(existsSync(join(stateRoot, "workspace")));
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

test("NSIS provides a directory page with safe per-user installation lifecycle", () => {
  const nsis = readFileSync(resolve(sourceRoot, "scripts/release/installer.nsi"), "utf8");
  assert.match(nsis, /!insertmacro MUI_PAGE_DIRECTORY/);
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
});
