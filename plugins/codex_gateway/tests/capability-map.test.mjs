import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("Codex extension maps each API once without granting provider lifecycle to models.register", async () => {
  const manifest = JSON.parse(await readFile(new URL("../plugin.json", import.meta.url), "utf8"));
  const capabilities = manifest.capabilities.provides;
  const apiNames = manifest.apis.map(api => api.name);
  const owned = capabilities.flatMap(group => group.apis);
  assert.equal(new Set(apiNames).size, apiNames.length);
  assert.deepEqual([...owned].sort(), [...apiNames].sort());

  const groups = Object.fromEntries(capabilities.map(group => [group.capability, group.apis]));
  assert.deepEqual([...groups["models.register"]].sort(), [
    "extension_models", "describe", "open", "close", "setup_status", "setup_key",
    "setup_start", "setup_login", "setup_stop", "setup_test", "uninstall",
  ].sort());
  assert.deepEqual([...groups["codex-gateway.provider"]].sort(),
    ["start", "begin_login", "status", "stop", "get_error"].sort());
  assert.equal(groups["models.register"].includes("begin_login"), false);
});
