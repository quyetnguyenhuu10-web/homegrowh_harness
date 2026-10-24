import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, readFile, readdir, realpath, rename,
  writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { audit, sourceRoot, releasePaths, appPackages } from "./audit.mjs";
import { trimModules } from "./trim-modules.mjs";
import { publishOverlay } from "./publish-overlay.mjs";

const forbiddenNames = new Set([
  ".git", ".github", ".account_sandbox", ".hh_stress", ".verify-audit",
  ".env", ".npmrc", ".cache", ".bun", ".vite", ".next", "test", "tests",
  "__tests__", "__pycache__", "coverage", "fixtures", "proofs", "demo",
  "docs", "build", "build-ci", "build-lint", "dist-test", "Debug", ".vs",
]);
const forbiddenExtensions = /\.(?:pem|pfx|p12|key|log|sqlite|sqlite3|db|db-journal|dmp|map|tsbuildinfo)$/i;
// Never remove ordinary runtime modules named credential.js, token.ts, or
// auth.js: their names describe code, not user secrets. Only refuse concrete
// credential payload formats and files with secret-like extensions.
const forbiddenBasenames = /^(?:\.env(?:\..*)?|(?:credentials?|secrets?|auth|token)\.(?:json|toml|ini|txt)|\.DS_Store)$/i;
const safeInside = (dir, entry) => {
  const rel = relative(dir, entry);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

function include(name, group, fullPath) {
  if (forbiddenNames.has(name)) return false;
  // This is a checked-in SSE parsing RULES document, not an access token.
  const permittedRules = fullPath && relative(sourceRoot, fullPath)
    .replaceAll("\\", "/") === "package/chat-workspace/lib/parse_token/src/token.json";
  if ((forbiddenBasenames.test(name) && !permittedRules) || forbiddenExtensions.test(name)) return false;
  if (name.startsWith(".verify") || name.startsWith(".normal-write-")) return false;
  if (group === "app" && (name === "node_modules" || name === "package-lock.json")) return false;
  return true;
}

async function copyTree(src, dst, root, group, copied, ancestors = new Set()) {
  const link = await lstat(src);
  const actual = link.isSymbolicLink() ? await realpath(src) : src;
  if (actual !== root && !safeInside(root, actual))
    throw new Error(`Refusing symlink/alias outside ${root}: ${src}`);
  const info = link.isSymbolicLink() ? await lstat(actual) : link;
  if (info.isDirectory()) {
    if (ancestors.has(actual)) throw new Error(`Cyclic symlink in distribution: ${src}`);
    const visited = new Set(ancestors); visited.add(actual);
    await mkdir(dst, { recursive: true });
    for (const entry of await readdir(actual)) {
      if (!include(entry, group, join(actual, entry))) continue;
      await copyTree(join(actual, entry), join(dst, entry), root, group, copied, visited);
    }
  } else if (info.isFile()) {
    await mkdir(dirname(dst), { recursive: true });
    await copyFile(actual, dst);
    copied.files++;
    copied.bytes += info.size;
    copied.byGroup[group] = (copied.byGroup[group] ?? 0) + info.size;
  } else {
    throw new Error(`Unsupported filesystem object: ${src}`);
  }
}

async function checksum(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

export async function stage({ plan = false, name = "win-x64-portable" } = {}) {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name))
    throw new Error("Stage name must be a simple lowercase directory name");
  const destination = resolve(sourceRoot, "release-dist", name);
  const scratch = resolve(sourceRoot, "release-dist", `.${name}-building`);
  const copied = { files: 0, bytes: 0, byGroup: {} };
  async function copyAllowed(relativeSource, relativeTarget = relativeSource, group = "app") {
    const original = resolve(sourceRoot, relativeSource);
    if (!safeInside(sourceRoot, original)) throw new Error(`Unsafe source: ${relativeSource}`);
    const target = resolve(scratch, "resources", "app", relativeTarget);
    await copyTree(original, target, sourceRoot, group, copied);
  }
  if (process.platform !== "win32") throw new Error("Windows portable stage must run on Windows");
  const validation = audit();
  if (!validation.ok) throw new Error(`Cannot stage incomplete build:\n${validation.errors.join("\n")}`);
  const bun = releasePaths.bun || (await import("node:child_process"))
    .execFileSync("where.exe", ["bun.exe"], { encoding: "utf8", windowsHide: true }).trim().split(/\r?\n/)[0];
  if (!(await lstat(bun)).isFile()) throw new Error(`Bun runtime not found: ${bun}`);
  if (plan) return { plan: true, destination, nativeBin: validation.nativeBin,
    electron: validation.electronDir, bun, packages: appPackages };
  // Never replace a previous stage: it may be under test or relied on by the
  // developer. The caller must explicitly remove the older release directory.
  try { await lstat(destination); throw new Error(`Release already exists: ${destination}`); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  try { await lstat(scratch); throw new Error(`Previous incomplete stage exists: ${scratch}`); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  await mkdir(scratch, { recursive: true });
  try {
    const runtime = resolve(scratch, "resources", "runtime");
    const app = resolve(scratch, "resources", "app");
    await copyTree(validation.electronDir, scratch, sourceRoot, "electron", copied);
    const electron = join(scratch, "electron.exe");
    await rename(electron, join(scratch, "Homegrowh Harness.exe"));
    await copyTree(validation.nativeBin, join(runtime, "bin"),
      await realpath(validation.nativeBin), "runtime", copied);
    const overlay = await publishOverlay(scratch);
    await mkdir(join(runtime, "configs"), { recursive: true });
    const installedConfig = resolve(validation.nativeBin, "../configs/runtimev2.toml");
    await copyFile(installedConfig, join(runtime, "configs", "runtimev2.toml"));
    await copyFile(bun, join(runtime, "bin", "bun.exe"));
    for (const relativeSource of [
      "COMPACTION.md", "configs/model_protocol.json", "configs/tool_results.json",
      "configs/extension.toml", "host/desktop/homegrowth_harness.ico",
    ]) await copyAllowed(relativeSource);
    for (const pkg of appPackages) await copyAllowed(pkg);
    await copyAllowed("host/desktop/dist");
    // Runtime JS/Bun imports resolve dependencies from the package-local
    // node_modules directories. Copy these only into staging, never mutate the
    // source package or run npm install during a release stage.
    for (const pkg of [...appPackages, "host/desktop"]) {
      const sourceModules = resolve(sourceRoot, pkg, "node_modules");
      try { await lstat(sourceModules); }
      catch (error) { if (error.code === "ENOENT") continue; throw error; }
      const target = resolve(app, pkg, "node_modules");
      await copyTree(sourceModules, target, sourceRoot, "modules", copied);
    }
    await copyAllowed("node_modules", "node_modules", "modules");
    // Current workspace package manifests declare two file: dependencies whose
    // developer node_modules have no materialized link. Supply portable
    // module aliases in the stage, without changing any core package sources.
    for (const [moduleName, source] of [
      ["desktop-protocol", "package/desktop_protocol"],
      ["mcp-workspace", "lib/mcp-workspace"],
    ]) {
      await copyTree(resolve(sourceRoot, source),
        resolve(app, "node_modules", "@hh", moduleName), sourceRoot, "modules", copied);
    }
    await copyAllowed("package/chat-workspace/src/prompt");
    await writeFile(join(app, "configs", "conversation.toml"),
      '[storage]\nconversation_db_directory = "unused-in-release; bootstrap overrides this"\n');
    await writeFile(join(app, "configs", "mcp.toml"), "# No personal MCP servers distributed.\n");
    await writeFile(join(app, "configs", "settings.toml"), "# User model settings are seeded under LOCALAPPDATA.\n");
    await copyFile(fileURLToPath(new URL("./bootstrap.cjs", import.meta.url)), join(app, "bootstrap.cjs"));
    await copyFile(fileURLToPath(new URL("./first-run.cjs", import.meta.url)), join(app, "first-run.cjs"));
    await writeFile(join(app, "package.json"), JSON.stringify({
      name: "homegrowh-harness", version: "0.1.0", private: true,
      main: "bootstrap.cjs", description: "Homegrowh Harness Windows portable distribution",
    }, null, 2) + "\n");
    // Assert absolute local paths and explicit credentials have not entered
    // the shipped user-facing configuration.
    for (const key of ["configs/conversation.toml", "configs/settings.toml", "configs/mcp.toml"]) {
      const value = await readFile(resolve(app, key), "utf8");
      if (/D:\/homegrowh_harness|D:\/hhdatabase|[A-Za-z]:\\Users\\|ngrok-free\.dev/i.test(value))
        throw new Error(`Personal development configuration leaked into ${key}`);
    }
    const manifest = {
      distribution: "portable-preview", platform: "win32-x64", appVersion: "0.1.0",
      payloadFiles: copied.files, payloadBytes: copied.bytes,
      bundles: Object.fromEntries(Object.entries(copied.byGroup).map(([k,v]) => [k, v])),
      criticalSha256: Object.fromEntries(await Promise.all([
        ["Homegrowh Harness.exe", join(scratch, "Homegrowh Harness.exe")],
        ["native", join(runtime, "bin", "homegrowth_harness.exe")],
        ["node", join(runtime, "bin", "node", "node.exe")],
        ["bun", join(runtime, "bin", "bun.exe")],
        ["desktop", join(app, "host", "desktop", "dist", "main.cjs")],
        ["overlay", overlay.exe],
      ].map(async ([artifactName, file]) => [artifactName, await checksum(file)]))),
    };
    await writeFile(join(scratch, "distribution-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
    await rename(scratch, destination);
    // Prune only the copied stage. The original checkout and every original
    // package/node_modules directory remain intact and writable for dev work.
    const trimmed = await trimModules({ appRoot: join(destination, "resources", "app") });
    const updated = { ...manifest, initialPayloadBytes: manifest.payloadBytes,
      trimmedModuleLocations: trimmed.removableModuleLocations,
      payloadBytes: await treeSize(destination),
      filesBeforeTrim: manifest.payloadFiles };
    delete updated.bundles;
    delete updated.payloadFiles;
    await writeFile(join(destination, "distribution-manifest.json"),
      JSON.stringify(updated, null, 2) + "\n");
    return { ok: true, destination, ...updated };
  } catch (error) {
    // Do not wipe partial bytes automatically; keep them for diagnosis and
    // prevent an accidental retry from overwriting a potentially valid stage.
    throw new Error(`Release staging stopped; inspect ${scratch} or ${destination}: ${error.message}`, { cause: error });
  }
}

async function treeSize(root) {
  let total = 0;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory()) total += await treeSize(join(root, entry.name));
    else if (entry.isFile()) total += (await lstat(join(root, entry.name))).size;
  }
  return total;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const flag = process.argv.indexOf("--name");
  stage({ plan: process.argv.includes("--plan"),
    name: flag < 0 ? undefined : process.argv[flag + 1] })
    .then(result => console.log(JSON.stringify(result, null, 2)))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
