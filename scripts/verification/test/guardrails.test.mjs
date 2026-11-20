import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "smol-toml";
import { checkOwnership } from "../../architecture/check_ownership.mjs";
import { checkManifests } from "../../contracts/check_manifests.mjs";
import { checkConfig } from "../../contracts/check_config.mjs";
import { checkSecrets } from "../../quality/check_secrets.mjs";

const repo = fileURLToPath(new URL("../../..", import.meta.url));
function fixture(fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "hh-guard-"));
  const write = (name, value) => {
    const target = path.join(root, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, value);
  };
  try { fn({ root, write }); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
}

test("ownership rejects cross-library TypeScript imports, even when library include checker cannot see them", () => fixture(({ root, write }) => {
  write("lib/a/src/a.ts", 'import { b } from "../../b/src/b.js";\nexport const a=b;\n');
  write("lib/b/src/b.ts", "export const b=1;\n");
  assert.equal(checkOwnership(root).violations[0]?.code, "LIB_DEPENDS_ON_LIB");
}));

test("ownership rejects upper-layer dependency and public CMake link", () => fixture(({ root, write }) => {
  write("lib/a/src/a.ts", 'import { makeError } from "@hh/plugin";\n');
  write("lib/a/CMakeLists.txt", "target_link_libraries(a PUBLIC b)\n");
  write("lib/b/CMakeLists.txt", "add_library(b INTERFACE)\n");
  assert.deepEqual(checkOwnership(root).violations.map((v) => v.code).sort(),
    ["CMAKE_LIB_DEPENDS_ON_LIB", "LIB_DEPENDS_ON_UPPER_LAYER"]);
}));

test("Host/extension imports are forbidden; only the Session rule permits integration tests", () => fixture(({ root, write }) => {
  write("plugins/tui/src/view.ts", 'import "../../../host/cli/src/main.js";\n');
  write("package/sessions/src/entry.ts", 'import "../../../plugins/session-api/src/index.js";\n');
  write("package/sessions/tests/wire.test.ts", 'import "../../../plugins/session-api/src/events.js";\n');
  assert.deepEqual(checkOwnership(root).violations.map((v) => v.code).sort(),
    ["EXTENSION_IMPORTS_HOST", "SESSION_DEPENDS_ON_HOST_OR_PLUGIN"]);
}));

test("manifests enforce schema, API uniqueness, required get_error, and path containment", () => fixture(({ root, write }) => {
  fs.mkdirSync(path.join(root, "package/plugin/src"), { recursive: true });
  fs.copyFileSync(path.join(repo, "package/plugin/src/plugin.schema.json"),
    path.join(root, "package/plugin/src/plugin.schema.json"));
  const original = JSON.parse(fs.readFileSync(path.join(repo, "package/plugin/plugin.json"), "utf8"));
  write("package/plugin/src/api.ts", "export const plugin = {};\n");
  const put = (value) => write("package/plugin/plugin.json", JSON.stringify(value));
  put(original);
  assert.deepEqual(checkManifests(root).violations, []);
  put({ ...original, apis: [...original.apis, original.apis[0]] });
  assert.ok(checkManifests(root).violations.some((v) => v.code === "INVALID_API_ID"));
  put({ ...original, apis: [] });
  assert.ok(checkManifests(root).violations.some((v) => v.code === "GET_ERROR_CONTRACT"));
  put({ ...original, execution: { ...original.execution, entry: "../../secret.js" } });
  assert.ok(checkManifests(root).violations.some((v) => v.code === "PLUGIN_ENTRY_ESCAPE"));
  put({ ...original, extra: true });
  assert.ok(checkManifests(root).violations.some((v) => v.code === "MANIFEST_SCHEMA"));
  put({ ...original, apis: original.apis.map((api, i) => i === 0 ? { ...api, output: { type: "unreal" } } : api) });
  assert.ok(checkManifests(root).violations.some((v) => v.code === "INVALID_API_SCHEMA"));
}));

test("config checker catches semantic errors but treats credential signatures as opaque", () => fixture(({ root, write }) => {
  const settings = fs.readFileSync(path.join(repo, "configs/settings.toml"), "utf8");
  const runtime = fs.readFileSync(path.join(repo, "configs/runtime.toml"), "utf8");
  write("configs/settings.toml", settings);
  write("configs/providers.toml", fs.readFileSync(path.join(repo, "configs/providers.toml"), "utf8"));
  write("configs/model_protocol.json",
    fs.readFileSync(path.join(repo, "configs/model_protocol.json"), "utf8"));
  write("configs/runtime.toml", runtime);
  const runtimeV2 = fs.readFileSync(path.join(repo, "configs/runtimev2.toml"), "utf8");
  write("configs/runtimev2.toml", runtimeV2);
  assert.deepEqual(checkConfig(root).violations, []);
  const withSettings = (mutate) => {
    const value = parse(settings);
    mutate(value);
    write("configs/settings.toml", stringify(value));
  };
  // Provider and credential_id are unrelated namespaces; this is valid.
  withSettings((value) => { value.model[0].credential_id = "arbitrary/credential"; });
  assert.deepEqual(checkConfig(root).violations, []);
  withSettings((value) => {
    let missing = "missing-model";
    while (value.model.some((model) => model.model_id === missing)) missing += "-missing";
    value.active_model = missing;
  });
  assert.ok(checkConfig(root).violations.some((v) => v.code === "ACTIVE_MODEL_MISSING"));
  withSettings((value) => { value.model[0].compact_threshold = value.model[0].context_limit + 1; });
  assert.ok(checkConfig(root).violations.some((v) => v.code === "INVALID_COMPACTION_THRESHOLD"));
  withSettings((value) => { value.model[0].multimodal = ["image", "vidio"]; });
  assert.ok(checkConfig(root).violations.some((v) => v.code === "INVALID_MODEL_MULTIMODAL"));
  withSettings((value) => { value.model[0].multimodal = ["image", "image"]; });
  assert.ok(checkConfig(root).violations.some((v) => v.code === "INVALID_MODEL_MULTIMODAL"));
  withSettings((value) => { value.model[0].multimodal = ["image", "video", "audio"]; });
  assert.deepEqual(checkConfig(root).violations, []);
  write("configs/settings.toml", settings);
  const invalidRuntime = parse(runtime);
  invalidRuntime.runtime.registry_mode = "invalid";
  write("configs/runtime.toml", stringify(invalidRuntime));
  assert.ok(checkConfig(root).violations.some((v) => v.code === "INVALID_REGISTRY_MODE"));
  write("configs/runtime.toml", runtime);
  for (const mutate of [
    (value) => { value.version = 1; },
    (value) => { value.permissions.read_execute_roots = []; },
    (value) => { value.permissions.read_execute_roots = ["relative"]; },
    (value) => { value.permissions.write_roots = ["D:/"]; },
    (value) => { value.runtime.registry_mode = "reconcile"; },
    (value) => { value.sandbox = { password: "fixture-only" }; },
    (value) => { value.sandbox = { runner_executable: "legacy.exe", account_name: "legacy-user" }; },
    (value) => { value.sandbox = {}; },
    (value) => { delete value.runtime.tool_runtime_executable; },
  ]) {
    const value = parse(runtimeV2);
    mutate(value);
    write("configs/runtimev2.toml", stringify(value));
    assert.ok(checkConfig(root).violations.some((v) => v.code.includes("RUNTIME_V2")));
  }
  const legacy = parse(runtimeV2);
  legacy.sandbox = { account_name: "legacy-user" };
  write("configs/runtimev2.toml", stringify(legacy));
  assert.ok(checkConfig(root).violations.some((v) => v.code === "LEGACY_RUNTIME_V2_SANDBOX"));
  write("configs/runtimev2.toml", runtimeV2);
  assert.deepEqual(checkConfig(root).violations, []);
}));

test("secret scanner catches key patterns without revealing values or reading outside repo", () => fixture(({ root, write }) => {
 write("src/clean.ts", "export const api = 'external';\n");
  write("src/token.ts", `const credential = "sk-${"X".repeat(40)}";\n`);
  write(".env", "foo=bar\n");
  const result = checkSecrets(root, ["src/clean.ts", "src/token.ts", ".env"]);
  assert.deepEqual(result.violations.map((v) => v.code).sort(),
    ["OPENAI_KEY", "TRACKED_ENV_FILE"]);
  assert.equal(JSON.stringify(result).includes("X".repeat(40)), false);
}));
