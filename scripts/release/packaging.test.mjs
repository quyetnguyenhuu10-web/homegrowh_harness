import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { bundleVcRuntime } from "./bundle-vc-runtime.mjs";
import { productionModuleClosure } from "./trim-modules.mjs";
import { releaseExtensionConfig, appPackages, requiredFiles, sourceRoot } from "./audit.mjs";
import { include } from "./stage.mjs";
import { pruneBrowserChunks } from "./prune-browser-chunks.mjs";
import { parse } from "smol-toml";

test("release excludes development diagnostics and private screenshots while retaining current renderer entries", () => {
  for (const file of ["plugins/chat-workspace/dist/.audit", "plugins/chat-workspace/dist/production-web",
    "plugins/chat-workspace/dist/computer-observation.png", "plugins/github/node-compile-cache"])
    assert.equal(include(file.split("/").at(-1), "app", join(sourceRoot, file)), false, file);
  assert.equal(include("pebr-3-process-too-wide-in-lane.ddlt.spec.d.ts", "modules"), false);
  for (const file of ["plugins/chat-workspace/dist/desktop", "plugins/chat-workspace/dist/plugin.mjs",
    "package/plugin/dist/process_buffer.public.js", "package/plugin/runtime/process_buffer.mjs",
    "host/runtime/runtime/execution_worker.mjs", "host/runtime/target/release/hh-host-runtime.exe"])
    assert.equal(include(file.split("/").at(-1), "app", join(sourceRoot, file)), true, file);
  for (const file of ["host/runtime/dist", "host/runtime/dist/main.public.js", "host/runtime/src", "host/runtime/runtime/managed_worker.mjs",
    "host/desktop/runtime/managed_worker.mjs", "plugins/chat-workspace/dist/backend", "package/chat-workspace/src/backend", "workspace-frontend/src/ui/runtime.public.tsx"])
    assert.equal(include(file.split("/").at(-1), "app", join(sourceRoot, file)), false, file);
  assert.ok(requiredFiles.includes("host/runtime/target/release/hh-host-runtime.exe"));
  assert.ok(requiredFiles.includes("vendor-backend/target/release/hh-vendor-backend.exe"));
  assert.ok(requiredFiles.includes("workspace-frontend/server.mjs"));
  assert.ok(requiredFiles.includes("workspace-frontend/surface-process.mjs"));
  assert.ok(requiredFiles.includes("host/runtime/runtime/execution_worker.mjs"));
  assert.ok(!requiredFiles.some(file => file.startsWith("host/runtime/dist/") || file.endsWith("managed_worker.mjs")));
  for (const file of ["plugins/chat-workspace/cli", "plugins/chat-workspace/bunfig.toml",
    "plugins/chat-workspace/scripts/build.ts", "plugins/chat-workspace/scripts/build-desktop.ts",
    "plugins/chat-workspace/scripts/dev.ts"])
    assert.equal(include(file.split("/").at(-1), "app", join(sourceRoot, file)), false, file);
  assert.equal(include("build", "modules", join(sourceRoot, "plugins/github/node_modules/dugite/build")), true,
    "dugite's CommonJS production entry lives in build/lib/index.js");
  assert.equal(include("build", "modules", join(sourceRoot, "plugins/github/node_modules/unrelated/build")), false);
  assert.equal(include("build", "app", join(sourceRoot, "plugins/github/build")), false);
});

test("execution worker retains schema loader dependencies without a TS Host package", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-execution-closure-"));
  try {
    const put = async (name, text) => {
      const file = join(root, name); await mkdir(join(file, ".."), { recursive: true }); await writeFile(file, text);
    };
    for (const name of ["ajv", "cbor-x", "smol-toml", "react", "react-dom", "esbuild"])
      await put(`node_modules/${name}/package.json`, JSON.stringify({ name }));
    await put("host/desktop/node_modules/electron/package.json", JSON.stringify({ name: "electron" }));
    await put("host/runtime/runtime/execution_worker.mjs", "// fixture");
    assert.ok(productionModuleClosure(root).missing.includes(join("host", "runtime", "runtime") + " -> @hh/plugin"));
    await put("node_modules/@hh/plugin/package.json", JSON.stringify({ dependencies: { ajv: "1" } }));
    await put("node_modules/@hh/error-contract/package.json", "{}");
    const closure = productionModuleClosure(root);
    assert.deepEqual(closure.missing, []);
    assert.ok(closure.wanted.has(join(root, "node_modules/@hh/plugin")));
    assert.ok(closure.wanted.has(join(root, "node_modules/@hh/error-contract")));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("release chunk pruning retains static, dynamic and transitive imports, but not stale hashes", async () => {
  await mkdir(join(sourceRoot, "build/release-dist"), { recursive: true });
  const root = await mkdtemp(join(sourceRoot, "build/release-dist/.chunk-test-"));
  try {
    await mkdir(join(root, "chunks"));
    await writeFile(join(root, "runtime.js"), 'import "./chunks/a.js"; export const lazy = import("./chunks/b.js");');
    await writeFile(join(root, "chunks/a.js"), 'import "./c.js";');
    await writeFile(join(root, "chunks/b.js"), 'export default "dynamic";');
    await writeFile(join(root, "chunks/c.js"), 'export default "transitive";');
    await writeFile(join(root, "chunks/stale.js"), "old development build");
    const result = await pruneBrowserChunks(root);
    assert.equal(result.removedFiles, 1);
    for (const name of ["a.js", "b.js", "c.js"]) assert.ok(await readFile(join(root, "chunks", name), "utf8"));
    await assert.rejects(readFile(join(root, "chunks/stale.js")), { code: "ENOENT" });
    await assert.rejects(pruneBrowserChunks(sourceRoot), /restricted to build\/release-dist/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("release preinstalls real shipped extensions including Terminal, without MCP server packages", () => {
  const ids = parse(releaseExtensionConfig).extension.map(item => item.id).sort();
  assert.deepEqual(ids, ["antigravity", "browser", "camera", "codex-gateway", "github", "open-file", "terminal"]);
  assert.ok(appPackages.includes("plugins/camera"));
  assert.ok(appPackages.includes("plugins/terminal"));
  assert.ok(!appPackages.includes("plugins/native-mcp"));
});

test("app-local CRT rejects missing/wrong-architecture binaries and copies only x64 redist DLLs", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-crt-"));
  try {
    const redist = join(root, "redist"), stage = join(root, "stage");
    await mkdir(redist);
    await assert.rejects(bundleVcRuntime(stage, redist), /Missing VC runtime/);
    const files = ["msvcp140.dll", "msvcp140_atomic_wait.dll", "vcruntime140.dll", "vcruntime140_1.dll"];
    const pe = Buffer.alloc(128); pe.write("MZ"); pe.writeUInt32LE(80, 0x3c);
    pe.writeUInt32LE(0x4550, 80); pe.writeUInt16LE(0x14c, 84);
    for (const name of files) await writeFile(join(redist, name), pe);
    await assert.rejects(bundleVcRuntime(stage, redist), /x64 PE/);
    pe.writeUInt16LE(0x8664, 84);
    for (const name of files) await writeFile(join(redist, name), pe);
    const result = await bundleVcRuntime(stage, redist);
    assert.equal(result.deployment, "app-local");
    for (const target of [stage, join(stage, "resources/runtime/bin"), join(stage, "resources/runtime/bin/node"),
      join(stage, "resources/app/bin"), join(stage, "resources/app/session-backend/bin")])
      for (const name of files) assert.deepEqual(await readFile(join(target, name)), pe);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("vendored Terminal dependencies are accepted only with the actual packaged artifacts", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-closure-"));
  try {
    const put = async (name, text) => {
      const file = join(root, name); await mkdir(join(file, ".."), { recursive: true }); await writeFile(file, text);
    };
    for (const name of ["ajv", "cbor-x", "smol-toml", "react", "react-dom", "esbuild"])
      await put(`node_modules/${name}/package.json`, JSON.stringify({ name }));
    await put("host/desktop/node_modules/electron/package.json", JSON.stringify({ name: "electron" }));
    await put("plugins/terminal/package.json", JSON.stringify({ dependencies: {
      "node-pty": "1.1.0", "@xterm/xterm": "6.0.0", "@xterm/addon-fit": "0.11.0",
    } }));
    assert.ok(productionModuleClosure(root).missing.some(item => item.includes("conpty.node")));
    for (const file of ["third_party/node-pty/package.json", "third_party/node-pty/lib/index.js",
      "third_party/node-pty/prebuilds/win32-x64/conpty.node", "third_party/xterm/package.json",
      "third_party/addon-fit/package.json", "dist/embedded.js"])
      await put(`plugins/terminal/${file}`, "fixture");
    assert.deepEqual(productionModuleClosure(root).missing, []);
  } finally { await rm(root, { recursive: true, force: true }); }
});
