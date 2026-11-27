import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, cp, lstat, mkdir, readFile, readdir, realpath, rename,
  writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { rcedit } from "rcedit";
import { audit, sourceRoot, appPackages } from "./audit.mjs";
import { trimModules } from "./trim-modules.mjs";
import { publishOverlay } from "./publish-overlay.mjs";
import { bundleVcRuntime } from "./bundle-vc-runtime.mjs";
import { pruneBrowserChunks } from "./prune-browser-chunks.mjs";
import { verifyNativeSessionRuntime } from "./native-protocol-smoke.mjs";
import { assertReleaseOAuthClean } from "./oauth-guard.mjs";
import { validatePackagedProtocolToolRules } from "./protocol-rules.mjs";

const forbiddenNames = new Set([
  ".git", ".github", ".account_sandbox", ".hh_stress", ".verify-audit",
  ".env", ".npmrc", ".cache", ".bun", ".vite", ".next", "test", "tests",
  "__tests__", "__pycache__", "coverage", "fixtures", "proofs", "demo",
  "docs", "build", "build-ci", "build-lint", "dist-test", "Debug", ".vs", "node-compile-cache",
]);
const forbiddenExtensions = /\.(?:pem|pfx|p12|key|dpapi|log|sqlite|sqlite3|db|db-journal|dmp|map|pdb|tsbuildinfo)$/i;
// Never remove ordinary runtime modules named credential.js, token.ts, or
// auth.js: their names describe code, not user secrets. Only refuse concrete
// credential payload formats and files with secret-like extensions.
const forbiddenBasenames = /^(?:\.env(?:\..*)?|(?:credentials?|secrets?|auth|token)\.(?:json|toml|ini|txt)|oauth\.local\.json|\.DS_Store)$/i;
const safeInside = (dir, entry) => {
  const rel = relative(dir, entry);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

const tokenRulesAssets = new Set([
  "lib/parse-token/dist/token.json",
  "plugins/chat-workspace/node_modules/@hh/parse-token/dist/token.json",
]);
export function include(name, group, fullPath) {
  // dugite's published CommonJS entry is build/lib/index.js, so pruning its
  // build/ directory leaves Git's managed worker unable to import the
  // package. Allow only this declared production module's compiled output;
  // application build trees remain excluded as before.
  const moduleBuild = group === "modules" && name === "build" && fullPath
    && relative(sourceRoot, fullPath).replaceAll("\\", "/") === "plugins/github/node_modules/dugite/build";
  if ((forbiddenNames.has(name) && !moduleBuild)
    || /\.(?:spec|test)\.(?:d\.)?[cm]?[jt]sx?$/i.test(name)) return false;
  // Dist trees can contain large local browser diagnostics/screenshots. They
  // are never release assets; module-internal .pnpm layouts remain supported.
  if (group === "app" && (name.startsWith(".") || name === "computer-observation.png")) return false;
  if (group === "app" && fullPath) {
    const rel = relative(sourceRoot, fullPath).replaceAll("\\", "/");
    if (rel.startsWith("plugins/") && /\/(?:plugin\.json|extension\.runtime\.toml)$/.test(rel)) return false;
    // Never ship retired backend implementations, including stale build output.
    if (rel === "host/runtime/dist" || rel.startsWith("host/runtime/dist/") ||
        rel === "host/runtime/src" || rel.startsWith("host/runtime/src/") ||
        rel === "host/runtime/runtime/managed_worker.mjs" ||
        rel === "host/runtime/runtime/execution_worker.mjs" ||
        rel === "package/plugin" || rel.startsWith("package/plugin/") ||
        rel === "host/desktop/runtime/managed_worker.mjs" ||
        rel === "package/chat-workspace" || rel.startsWith("package/chat-workspace/") ||
        ["src", "lib", "scripts"].some(dir => rel === "workspace-frontend/" + dir || rel.startsWith("workspace-frontend/" + dir + "/")) ||
        rel === "plugins/chat-workspace/dist/backend" || rel.startsWith("plugins/chat-workspace/dist/backend/"))
      return false;
    // The installed application uses Electron Node. Legacy standalone TUI and
    // development-only scripts require a separate toolchain and must not be
    // mistaken for production extension-deploy inputs.
    if (rel === "plugins/chat-workspace/cli" ||
        rel === "plugins/chat-workspace/bunfig.toml" ||
        ["plugins/chat-workspace/scripts/build.ts",
          "plugins/chat-workspace/scripts/build-desktop.ts"].includes(rel) ||
        rel.startsWith("plugins/chat-workspace/scripts/dev-") ||
        rel === "plugins/chat-workspace/scripts/dev.ts")
      return false;
    const prefix = "plugins/chat-workspace/dist/";
    if (rel.startsWith(prefix) && rel.slice(prefix.length).split("/")[0] !== "desktop")
      return false;
  }
  // Only the built SDK rules and its two declared packed consumer copies are
  // assets, never arbitrary token.json files or the former source-tree path.
  const permittedRules = fullPath && tokenRulesAssets.has(relative(sourceRoot, fullPath).replaceAll("\\", "/"));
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

async function requireAbsent(path) {
  try { await lstat(path); throw new Error(`Release already exists: ${path}`); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
}

// Windows Defender and other indexers can temporarily hold new directory
// entries open. Retry only sharing/access errors, never replace a destination.
export async function publishStageDirectory(scratch, destination, {
  move = rename, checkAbsent = requireAbsent, sleep = delay, attempts = 12,
} = {}) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    await checkAbsent(destination);
    try { await move(scratch, destination); return; }
    catch (error) {
      if (!["EPERM", "EACCES", "EBUSY"].includes(error.code) || attempt + 1 === attempts)
        throw error;
      await sleep(Math.min(1000, 150 * (attempt + 1)));
    }
  }
}

async function verifyResumeManifest(root, manifest, version) {
  if (manifest.distribution !== "portable-preview" || manifest.platform !== "win32-x64" ||
      manifest.appVersion !== version || manifest.vcRuntime?.deployment !== "app-local" ||
      !Number.isSafeInteger(manifest.payloadBytes) || manifest.payloadBytes <= 0)
    throw new Error("Cannot resume: invalid staging manifest");
  const paths = {
    "Homegrowh Harness.exe": "Homegrowh Harness.exe",
    native: "resources/runtime/bin/homegrowth_harness.exe",
    node: "resources/runtime/bin/node/node.exe",
    desktop: "resources/app/host/desktop/dist/main.cjs",
    sessionBackend: "resources/app/session-backend/bin/hh-root-transport-g4.exe",
    workspaceBackend: "resources/app/bin/hh-chat-backend.exe",
    vendorBackend: "resources/app/bin/hh-vendor-backend.exe",
    hostRuntime: "resources/app/bin/hh-host-runtime.exe",
    workspaceFrontend: "resources/app/workspace-frontend/dist/index.html",
    workspaceFrontendServer: "resources/app/workspace-frontend/server.mjs",
    workspaceFrontendSurface: "resources/app/workspace-frontend/surface-process.mjs",
    overlay: "resources/runtime/bin/computer_use_overlay/RippleOverlay.exe",
    jobOwner: "resources/runtime/bin/job_owner.exe",
  };
  for (const [key, path] of Object.entries(paths))
    if (!manifest.criticalSha256?.[key] || await checksum(join(root, path)) !== manifest.criticalSha256[key])
      throw new Error("Cannot resume: staging checksum mismatch: " + key);
  // Old staging code predated this local configuration exclusion.
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (entry.isFile() && /^(?:oauth\.local\.json)$|\.dpapi$/i.test(entry.name))
      throw new Error("Cannot resume: local credential payload in scratch");
  }
}

async function finalizeStageContent(scratch, manifest, skippedModules = 0) {
  await assertReleaseOAuthClean(join(scratch, "resources", "app"));
  validatePackagedProtocolToolRules(join(scratch, "resources", "app"));
  // Complete all mutations before publication, so an EPERM at rename never
  // leaves a publicly named but unfinalized distribution.
  let updated = manifest;
  if (!Number.isSafeInteger(manifest.trimmedModuleLocations) || !manifest.browserChunks) {
    const trimmed = await trimModules({ appRoot: join(scratch, "resources", "app") });
    const browserChunks = await pruneBrowserChunks(join(scratch, "resources/app/plugins/chat-workspace/dist/desktop"));
    updated = { ...manifest, initialPayloadBytes: manifest.payloadBytes, browserChunks,
      trimmedModuleLocations: skippedModules + trimmed.removableModuleLocations,
      payloadBytes: await treeSize(scratch),
      filesBeforeTrim: manifest.payloadFiles };
    delete updated.bundles;
    delete updated.payloadFiles;
    await writeFile(join(scratch, "distribution-manifest.json"),
      JSON.stringify(updated, null, 2) + "\n");
  }
  return updated;
}

async function finalizeStage(scratch, destination, manifest) {
  const updated = await finalizeStageContent(scratch, manifest);
  await publishStageDirectory(scratch, destination);
  return { ok: true, destination, ...updated };
}

// An explicit recovery option for persistent Windows locks. Copy only retained
// dependencies, never delete locked files or close the user's editor.
// A destination is not installer-ready until its finalized manifest exists.
async function recoverStageByCopy(scratch, destination, manifest) {
  const trim = await trimModules({ plan: true, includeOrphans: true,
    appRoot: join(scratch, "resources", "app") });
  const excluded = new Set([...trim.removalPaths, join(scratch, "distribution-manifest.json")]);
  await mkdir(destination);
  for (const name of await readdir(scratch)) {
    const path = join(scratch, name);
    if (excluded.has(path)) continue;
    await cp(path, join(destination, name), { recursive: true, force: false, errorOnExist: true,
      filter: path => !excluded.has(path) });
  }
  const initial = { ...manifest, browserChunks: undefined, trimmedModuleLocations: undefined,
    payloadBytes: manifest.initialPayloadBytes ?? manifest.payloadBytes };
  await verifyResumeManifest(destination, initial, manifest.appVersion);
  const updated = await finalizeStageContent(destination, initial, trim.removableModuleLocations);
  return { ok: true, destination, recoveredByCopy: true, retainedScratch: scratch, ...updated };
}

export async function stage({ plan = false, resume = false, resumeCopy = false, name = "win-x64-portable", version = "0.1.0" } = {}) {
  if (!/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(version))
    throw new Error("Invalid release version");
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name))
    throw new Error("Stage name must be a simple lowercase directory name");
  const destination = resolve(sourceRoot, "build/release-dist", name);
  const scratch = resolve(sourceRoot, "build/release-dist", `.${name}-building`);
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
  await assertReleaseOAuthClean(sourceRoot);
  if (plan) return { plan: true, destination, nativeBin: validation.nativeBin,
    electron: validation.electronDir, packages: appPackages };
  // Never replace a previous stage: it may be under test or relied on by the
  // developer. The caller must explicitly remove the older release directory.
  try { await lstat(destination); throw new Error(`Release already exists: ${destination}`); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  if (resume || resumeCopy) {
    const info = await lstat(scratch);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Invalid resume scratch directory");
    const manifest = JSON.parse(await readFile(join(scratch, "distribution-manifest.json"), "utf8"));
    await verifyResumeManifest(scratch, manifest, version);
    await assertReleaseOAuthClean(join(scratch, "resources", "app"));
    if (resumeCopy) return recoverStageByCopy(scratch, destination, manifest);
    return finalizeStage(scratch, destination, manifest);
  }
  try { await lstat(scratch); throw new Error(`Previous incomplete stage exists: ${scratch}`); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  // A stale homegrowth_harness.exe can pass file audits and Electron startup
  // while its Session role still emits protocol 3 (Host requires 5).
  // Fail BEFORE copying gigabytes or publishing an unusable installer.
  await verifyNativeSessionRuntime(join(validation.nativeBin, "homegrowth_harness.exe"));
  await mkdir(scratch, { recursive: true });
  try {
    const runtime = resolve(scratch, "resources", "runtime");
    const app = resolve(scratch, "resources", "app");
    await copyTree(validation.electronDir, scratch, sourceRoot, "electron", copied);
    const electron = join(scratch, "electron.exe");
    await rename(electron, join(scratch, "Homegrowh Harness.exe"));
    // Renaming Electron.exe does not replace its PE icon. Windows Explorer,
    // taskbar and the Start menu use the embedded group-icon resource.
    await rcedit(join(scratch, "Homegrowh Harness.exe"), {
      icon: resolve(sourceRoot, "host/desktop/homegrowth_harness.ico"),
      "version-string": { ProductName: "Homegrowth Harness", FileDescription: "Homegrowth Harness" },
    });
    await copyTree(validation.nativeBin, join(runtime, "bin"),
      await realpath(validation.nativeBin), "runtime", copied);
    await verifyNativeSessionRuntime(join(runtime, "bin", "homegrowth_harness.exe"));
    // The explicit native input is the verified production payload.
    const verifiedOwner = resolve(validation.nativeBin, "job_owner.exe");
    if (!(await lstat(verifiedOwner).catch(() => null))?.isFile())
      throw new Error("Missing Job Owner in verified native input");
    await copyFile(verifiedOwner, join(runtime, "bin", "job_owner_host.exe"));
    const overlay = await publishOverlay(scratch);
    const vcRuntime = await bundleVcRuntime(scratch);
    await mkdir(join(runtime, "configs"), { recursive: true });
    const installedConfig = resolve(validation.nativeBin, "../configs/runtimev2.toml");
    await copyFile(installedConfig, join(runtime, "configs", "runtimev2.toml"));
    for (const relativeSource of [
      "COMPACTION.md", "configs/model_protocol.json", "configs/tool_results.json",
      "configs/providers.toml",
      "host/desktop/homegrowth_harness.ico",
      // ExtensionDeploy is available inside installed releases too. Ship the
      // same source and packaging contracts the agent is instructed to read.
      "skill/add_plugin/SKILL.md", "docs/ENGINEERING_RULES.md",
      "docs/ERROR_SCHEMA.md", "AGENTS.md", "CONTRACT.md",
    ]) await copyAllowed(relativeSource);
    await writeFile(join(app, "configs", "chat-workspace.toml"),
      '[storage]\nworkspace_db_directory = ""\n');
    await copyAllowed("session-backend/build/release/hh-root-transport-g4.exe", "session-backend/bin/hh-root-transport-g4.exe");
    await copyAllowed("workspace-backend/build/release/hh-chat-backend.exe", "bin/hh-chat-backend.exe");
    await copyAllowed("vendor-backend/target/release/hh-vendor-backend.exe", "bin/hh-vendor-backend.exe");
    await copyAllowed("host/runtime/target/release/hh-host-runtime.exe", "bin/hh-host-runtime.exe");
    for (const name of ["backend.toml", "model_protocol.json", "protocol", "tool_results.json"])
      await copyAllowed("session-backend/configs/" + name);
    for (const name of ["model_protocol.json", "tool_results.json"])
      await copyAllowed("workspace-backend/standalone/configs/" + name, "configs/" + name);
    await copyAllowed("workspace-backend/standalone/assets", "assets");
    for (const pkg of appPackages) await copyAllowed(pkg);
    for (const name of ["server.mjs", "surface-process.mjs", "dist"])
      await copyAllowed("workspace-frontend/" + name);
    // Chat Workspace retains only the independently served renderer assets.
    await copyAllowed("plugins/chat-workspace/dist/desktop");
    await copyAllowed("host/desktop/dist");
    await copyAllowed("host/desktop/configs/extensions.toml");
    // Runtime JS/Electron Node imports resolve dependencies from the package-local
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
    // Agent-generated extensions can compile TypeScript on an offline user
    // machine. esbuild is deliberately distributed as an app-owned compiler,
    // not an implicit Host development dependency (or a Bun replacement
    // fetched from npm at deploy time).
    for (const moduleName of ["esbuild", "@esbuild/win32-x64"]) {
      await copyTree(resolve(sourceRoot, "host/desktop/node_modules", moduleName),
        resolve(app, "node_modules", moduleName), sourceRoot, "modules", copied);
    }
    // cbor-x is installed under the Desktop package in this workspace, but
    // the portable runtime module closure also resolves it from the app root.
    // Materialize the same installed version in the isolated stage only.
    // This is a packaging alias, not an npm install or a source-tree change.
    if (!(await lstat(resolve(app, "node_modules/cbor-x/package.json")).catch(() => null))) {
      await copyTree(resolve(sourceRoot, "host/desktop/node_modules/cbor-x"),
        resolve(app, "node_modules/cbor-x"), sourceRoot, "modules", copied);
    }
    // Current workspace package manifests declare two file: dependencies whose
    // developer node_modules have no materialized link. Supply portable
    // module aliases in the stage, without changing any core package sources.
    for (const [moduleName, source] of [
      ["desktop-protocol", "package/desktop_protocol"],
      ["error-contract", "package/error_contract"],
      ["mcp-workspace", "lib/mcp-workspace"],
    ]) {
      await copyTree(resolve(sourceRoot, source),
        resolve(app, "node_modules", "@hh", moduleName), sourceRoot, "modules", copied);
    }
    // Public asset resolution from runtime.mjs must work in a portable install.
    // Ship the parser artifact, not its source, proofs or dev node_modules.
    await copyAllowed("lib/parse-token/package.json", "node_modules/@hh/parse-token/package.json", "modules");
    await copyAllowed("lib/parse-token/dist", "node_modules/@hh/parse-token/dist", "modules");
    await copyAllowed("lib/tool-status/package.json", "node_modules/@hh/tool-status/package.json", "modules");
    await copyAllowed("lib/tool-status/dist", "node_modules/@hh/tool-status/dist", "modules");
    await writeFile(join(app, "configs", "conversation.toml"),
      '[storage]\nconversation_db_directory = ""\n');
    await writeFile(join(app, "configs", "mcp.toml"), "# No personal MCP servers distributed.\n");
    await writeFile(join(app, "configs", "settings.toml"), "# User model settings are seeded under LOCALAPPDATA.\n");
    await copyFile(fileURLToPath(new URL("./bootstrap.cjs", import.meta.url)), join(app, "bootstrap.cjs"));
    await copyFile(fileURLToPath(new URL("./rust-backends.cjs", import.meta.url)), join(app, "rust-backends.cjs"));
    await copyFile(fileURLToPath(new URL("./first-run.cjs", import.meta.url)), join(app, "first-run.cjs"));
    await copyFile(fileURLToPath(new URL("./install-config.cjs", import.meta.url)), join(app, "install-config.cjs"));
    await writeFile(join(app, "package.json"), JSON.stringify({
      name: "homegrowh-harness", version, private: true,
      main: "bootstrap.cjs", description: "Homegrowth Harness Windows portable distribution",
    }, null, 2) + "\n");
    // Assert absolute local paths and explicit credentials have not entered
    // the shipped user-facing configuration.
    for (const key of ["configs/conversation.toml", "configs/chat-workspace.toml", "configs/settings.toml", "configs/mcp.toml"]) {
      const value = await readFile(resolve(app, key), "utf8");
      if (/D:\/homegrowh_harness|D:\/hhdatabase|[A-Za-z]:\\Users\\|ngrok-free\.dev/i.test(value))
        throw new Error(`Personal development configuration leaked into ${key}`);
    }
    const manifest = {
      distribution: "portable-preview", platform: "win32-x64", appVersion: version,
      channel: "internal-unsigned", vcRuntime,
      payloadFiles: copied.files, payloadBytes: copied.bytes,
      bundles: Object.fromEntries(Object.entries(copied.byGroup).map(([k,v]) => [k, v])),
      criticalSha256: Object.fromEntries(await Promise.all([
        ["Homegrowh Harness.exe", join(scratch, "Homegrowh Harness.exe")],
        ["native", join(runtime, "bin", "homegrowth_harness.exe")],
        ["sessionBackend", join(app, "session-backend/bin/hh-root-transport-g4.exe")],
        ["workspaceBackend", join(app, "bin/hh-chat-backend.exe")],
        ["vendorBackend", join(app, "bin/hh-vendor-backend.exe")],
        ["workspaceFrontend", join(app, "workspace-frontend/dist/index.html")],
        ["workspaceFrontendServer", join(app, "workspace-frontend/server.mjs")],
        ["workspaceFrontendSurface", join(app, "workspace-frontend/surface-process.mjs")],
        ["hostRuntime", join(app, "bin/hh-host-runtime.exe")],
        ["node", join(runtime, "bin", "node", "node.exe")],
        ["desktop", join(app, "host", "desktop", "dist", "main.cjs")],
        ["jobOwner", join(runtime, "bin", "job_owner.exe")],
        ["overlay", overlay.exe],
      ].map(async ([artifactName, file]) => [artifactName, await checksum(file)]))),
    };
    await writeFile(join(scratch, "distribution-manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
    return await finalizeStage(scratch, destination, manifest);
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
  stage({ plan: process.argv.includes("--plan"), resume: process.argv.includes("--resume"),
    resumeCopy: process.argv.includes("--resume-copy"),
    name: flag < 0 ? undefined : process.argv[flag + 1],
    version: process.argv.includes("--version") ? process.argv[process.argv.indexOf("--version") + 1] : undefined })
    .then(result => console.log(JSON.stringify(result, null, 2)))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}
