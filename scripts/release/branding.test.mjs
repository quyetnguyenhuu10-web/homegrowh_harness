import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = name => readFileSync(new URL(name, import.meta.url), "utf8");
test("Setup branding is corrected while installation/data identity remains stable", () => {
  const text = source("installer.nsi");
  for (const label of ['Name "Homegrowth Harness"', '"ProductName" "Homegrowth Harness"',
    '"FileDescription" "Homegrowth Harness internal offline Setup"',
    '"DisplayName" "Homegrowth Harness (Preview)"',
    '!define HH_STARTMENU "Homegrowth Harness Preview"',
    'MUI_FINISHPAGE_RUN_TEXT "Launch Homegrowth Harness"']) assert.ok(text.includes(label), label);
  for (const identity of ['Uninstall\\HomegrowhHarnessPreview',
    '!define HH_MARKER ".homegrowh-managed-install"',
    '!define HH_MARKER_TEXT "HomegrowhHarness:NSIS:1"',
    'InstallDir "$LOCALAPPDATA\\Programs\\Homegrowh Harness Preview"',
    '"$LOCALAPPDATA\\Homegrowh Harness"',
    'MUI_FINISHPAGE_RUN "$INSTDIR\\app\\Homegrowh Harness.exe"']) assert.ok(text.includes(identity), identity);
  assert.ok(text.includes('Delete "$SMPROGRAMS\\${HH_LEGACY_STARTMENU}\\Homegrowh Harness.lnk"'));
  assert.ok(text.includes('CreateShortCut "$SMPROGRAMS\\${HH_STARTMENU}\\Homegrowth Harness.lnk"'));
  assert.ok(text.includes('Delete "$DESKTOP\\Homegrowh Harness Preview.lnk"'));
  assert.doesNotMatch(text, /RMDir \/r "\$(?:SMPROGRAMS|DESKTOP)/);
});

test("packaging and publishing keep corrected and byte-identical legacy asset pairs", () => {
  const pack = source("make-installer.mjs"), publish = source("publish-update.mjs");
  for (const text of [pack, publish]) {
    assert.ok(text.includes('`Homegrowth-Harness-Setup-${version}-win-x64.exe`'));
    assert.ok(text.includes('`Homegrowh-Harness-Setup-${version}-win-x64.exe`'));
  }
  assert.ok(pack.includes("copyFile(output, legacyOutput, constants.COPYFILE_EXCL)"));
  assert.ok(pack.includes('`${legacyOutput}.sha256`'));
  assert.ok(publish.includes('legacyDigest.digest("hex") !== expected[1].toLowerCase()'));
  assert.ok(publish.includes("setup, checksum, legacySetup, legacyChecksum"));
  assert.ok(source("stage.mjs").includes('ProductName: "Homegrowth Harness", FileDescription: "Homegrowth Harness"'));
});
