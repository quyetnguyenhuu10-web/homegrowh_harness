import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, stringify } from "smol-toml";

export const sourceRoot = resolve(import.meta.dirname, "../..");
export const releasePaths = {
  nativeDir: process.env.HH_RELEASE_NATIVE_BIN ||
    (process.platform === "win32" && process.env.LOCALAPPDATA
      ? join(process.env.LOCALAPPDATA, "Programs", "Homegrowh Harness", "bin")
      : join(sourceRoot, "executable")),
  desktop: join(sourceRoot, "host", "desktop"),
};

// Package the actual declared extensions, rather than maintaining a second
// shorter hand-written list that can silently omit a required process entry.
const extensions = parse(readFileSync(join(sourceRoot, "configs/extension.toml"), "utf8")).extension;
if (!Array.isArray(extensions)) throw new Error("Missing configs/extension.toml extensions");
// Terminal is distributed independently in development, but is preinstalled
// in the internal release. Do not import a developer profile/published store.
const terminal = parse(readFileSync(join(sourceRoot, "plugins/terminal/extension.toml"), "utf8")).extension;
if (!extensions.some(item => item.id === "terminal")) extensions.push(...terminal);
export const releaseExtensionConfig = stringify({ version: 1, extension: extensions });
const extensionPackages = extensions.map(item => {
  const directory = item.directory ?? item.id;
  if (typeof directory !== "string" || !/^[a-z][a-z0-9_-]*$/.test(directory))
    throw new Error("Invalid configured extension directory");
  return "plugins/" + directory;
});
export const appPackages = [...new Set([
  "package/plugin", "package/error_contract",
  "package/desktop_protocol", "package/tools",
  "lib/mcp-workspace",
  "lib/message_hub", "lib/model_protocol",
  ...extensionPackages,
])];
export const requiredFiles = [
  "lib/tool-status/package.json", "lib/tool-status/dist/tool_status.public.js",
  "lib/tool-status/dist/tool_status.public.d.ts", "lib/tool-status/dist/json_failure.js",
  "lib/tool-status/dist/json_failure.d.ts", "lib/tool-status/dist/tool_status.json",
  "lib/parse-token/package.json", "lib/parse-token/dist/parse_token.public.js",
  "lib/parse-token/dist/parse_token.public.d.ts", "lib/parse-token/dist/token.json",
  "host/desktop/dist/main.cjs", "host/desktop/dist/preload.cjs",
  "host/desktop/dist/workspace_frontend_preload.cjs",
  "host/desktop/dist/desktop_application_preload.cjs",
  ...["home", "mcp", "personalization"].flatMap(tab => ["html", "js", "css"].map(ext => "host/desktop/dist/applications/" + tab + "." + ext)),
  "workspace-frontend/server.mjs", "workspace-frontend/surface-process.mjs", "workspace-frontend/dist/index.html",
  "host/desktop/homegrowth_harness.ico", "plugins/chat-workspace/dist/plugin.mjs",
  "plugins/chat-workspace/plugin.json",
  "plugins/chat-workspace/dist/desktop/index.html",
  "session-backend/build/release/hh-root-transport-g4.exe",
  "workspace-backend/build/release/hh-chat-backend.exe",
  "vendor-backend/target/release/hh-vendor-backend.exe",
  "session-backend/configs/backend.toml", "session-backend/configs/model_protocol.json",
  "session-backend/configs/protocol", "session-backend/configs/tool_results.json",
  "workspace-backend/standalone/configs/model_protocol.json",
  "workspace-backend/standalone/configs/tool_results.json", "workspace-backend/standalone/assets",
  "package/plugin/dist/index.js", "package/plugin/dist/process_buffer.public.js",
  "package/plugin/runtime/process_buffer.mjs",
  "host/runtime/target/release/hh-host-runtime.exe",
  "host/runtime/runtime/execution_worker.mjs",
  "configs/model_protocol.json",
  "configs/tool_results.json", "configs/extension.toml", "COMPACTION.md",
];
const requiredBin = ["homegrowth_harness.exe", "job_owner.exe", "node/node.exe",
  "tool_runtime_tools/src/_runtime/tool_host_operation.public.js", "computer_use_overlay", "cursors"];

/** Pure checks; do not build or alter the developer checkout. */
export function audit(root = sourceRoot, nativeBin = releasePaths.nativeDir) {
  const errors = [], warnings = [];
  if (process.platform !== "win32") warnings.push("Windows x64 distribution must be built/tested on Windows");
  for (const name of [...requiredFiles, ...appPackages]) {
    if (!existsSync(join(root, name))) errors.push(`Missing app artifact: ${name}`);
  }
  for (const extension of extensions) {
    const directory = join(root, "plugins", extension.directory ?? extension.id);
    const artifacts = ["plugin.json", ...(extension.logic === "process" ? [extension.process_entry] : []),
      ...(extension.view === "right.panel" ? [`dist/${extension.script}`, `dist/${extension.style}`] : [])];
    for (const artifact of artifacts)
      if (!existsSync(join(directory, artifact))) errors.push(`Missing extension artifact: ${extension.id}/${artifact}`);
  }
  for (const name of requiredBin) {
    if (!existsSync(join(nativeBin, name))) errors.push(`Missing native artifact: ${name}`);
  }
  const desktopElectron = join(root, "host", "desktop", "node_modules", "electron", "dist");
  if (!existsSync(join(desktopElectron, "electron.exe"))) errors.push("Electron runtime not installed in host/desktop/node_modules");
  try {
    const settings = readFileSync(join(root, "configs", "settings.toml"), "utf8");
    if (/D:\/homegrowh_harness|D:\/hhdatabase|127\.0\.0\.1|ngrok/i.test(settings))
      warnings.push("Developer settings are machine-specific; stage must replace them, never copy them");
  } catch { errors.push("Developer config settings.toml missing"); }
  for (const p of ["node", "tool_runtime_tools"]) {
    const at = join(nativeBin, p);
    if (existsSync(at) && !statSync(at).isDirectory()) errors.push(`Not a directory: bin/${p}`);
  }
  return { ok: !errors.length, errors, warnings, nativeBin, electronDir: desktopElectron };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = audit();
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}
