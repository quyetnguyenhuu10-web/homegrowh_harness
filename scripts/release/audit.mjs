import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

export const sourceRoot = resolve(import.meta.dirname, "../..");
export const releasePaths = {
  nativeDir: process.env.HH_RELEASE_NATIVE_BIN ||
    (process.platform === "win32" && process.env.LOCALAPPDATA
      ? join(process.env.LOCALAPPDATA, "Programs", "Homegrowh Harness", "bin")
      : join(sourceRoot, "executable")),
  desktop: join(sourceRoot, "host", "desktop"),
  bun: process.env.HH_RELEASE_BUN || process.env.HH_DESKTOP_BUN || "",
};

export const appPackages = [
  "package/chat-workspace", "package/plugin", "package/error_contract",
  "package/desktop_protocol", "package/tools",
  "lib/conversation-store", "lib/session-runtime-v2", "lib/mcp-workspace",
  "lib/message_hub", "lib/model_protocol",
  "plugins/chat-workspace", "plugins/github", "plugins/chatgpt-web",
  "plugins/codex_gateway",
];
export const requiredFiles = [
  "host/desktop/dist/main.cjs", "host/desktop/dist/preload.cjs",
  "host/desktop/homegrowth_harness.ico", "plugins/chat-workspace/dist/plugin.mjs",
  "plugins/chat-workspace/dist/desktop/index.html",
  "plugins/chat-workspace/desktop/backend/main.ts",
  "package/chat-workspace/src/runtime.public.ts",
  "package/plugin/dist/index.js", "configs/model_protocol.json",
  "configs/tool_results.json", "configs/extension.toml", "COMPACTION.md",
];
const requiredBin = ["homegrowth_harness.exe", "job_owner.exe", "node/node.exe",
  "tool_runtime_tools/src/_runtime/tool_host.js", "computer_use_overlay", "cursors"];

/** Pure checks; do not build or alter the developer checkout. */
export function audit(root = sourceRoot, nativeBin = releasePaths.nativeDir) {
  const errors = [], warnings = [];
  if (process.platform !== "win32") warnings.push("Windows x64 distribution must be built/tested on Windows");
  for (const name of [...requiredFiles, ...appPackages]) {
    if (!existsSync(join(root, name))) errors.push(`Missing app artifact: ${name}`);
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
