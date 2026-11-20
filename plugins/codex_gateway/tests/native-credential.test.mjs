import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readCredentialCommand } from "../dist/backend/native-credential.mjs";

test("Codex credential executable and args come only from runtimev2.toml", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hh-codex-native-config-"));
  const config = join(dir, "runtimev2.toml");
  const former = process.env.HH_RUNTIME_CONFIG_PATH;
  try {
    await writeFile(config, [
      "version = 2",
      "[runtime]",
      "credential_executable = { path = '../runtime/native/real-credential.exe', arguments = ['--', 'credential'] }",
    ].join("\n"));
    process.env.HH_RUNTIME_CONFIG_PATH = config;
    assert.deepEqual(readCredentialCommand(), {
      executable: resolve(dir, "../runtime/native/real-credential.exe"),
      args: ["--", "credential"],
    });
    delete process.env.HH_RUNTIME_CONFIG_PATH;
    assert.throws(() => readCredentialCommand(), /HH_RUNTIME_CONFIG_PATH/);
    assert.throws(() => readCredentialCommand("relative/runtimev2.toml"), /HH_RUNTIME_CONFIG_PATH/);
    await writeFile(config, "version = 2\n[runtime]\n");
    assert.throws(() => readCredentialCommand(config), /credential_executable/);
  } finally {
    if (former === undefined) delete process.env.HH_RUNTIME_CONFIG_PATH;
    else process.env.HH_RUNTIME_CONFIG_PATH = former;
    await rm(dir, { recursive: true, force: true });
  }
});

test("Codex credential module does not import development-only runtime-install script", async () => {
  const module = await readFile(new URL("../dist/setup-local-key.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(module, /scripts\/runtime-install\.mjs/);
  const imported = await import("../dist/setup-local-key.mjs");
  assert.equal(typeof imported.ensureLocalCredential, "function");
  assert.equal(typeof imported.storeHarnessCredential, "function");
});
