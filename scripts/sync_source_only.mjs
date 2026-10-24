// Sync the original source tree into its clean, source-only copy.
// Usage: node scripts/sync_source_only.mjs --to D:\homegrowth-harness [--plan]
// Keep this exclusion policy aligned with copy_source_only.mjs.
import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, readFile, readdir, realpath, rename, rm } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const source = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const targetFlag = process.argv.indexOf("--to");
if (targetFlag < 0 || !process.argv[targetFlag + 1] || !isAbsolute(process.argv[targetFlag + 1]))
  throw Error("Usage: node scripts/sync_source_only.mjs --to <absolute-existing-directory> [--plan]");
const destination = resolve(process.argv[targetFlag + 1]);
const plan = process.argv.includes("--plan");
const within = (root, path) => {
  const r = relative(root, path);
  return r === "" || (r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r));
};
if (within(source, destination) || within(destination, source))
  throw Error("Source and destination must not contain each other");
const destStat = await lstat(destination);
if (!destStat.isDirectory() || destStat.isSymbolicLink()) throw Error("Destination must be a real directory");

const rootDirectories = new Set([
  ".github", ".githooks", "cmake", "configs", "docs", "formal_verification",
  "host", "include", "lib", "package", "plugins", "scripts", "skill", "src", "tests",
]);
const excludedDirectories = new Set([
  ".git", ".account_sandbox", ".hh_stress", "node_modules", "dist", "build", "build-ci",
  "build-lint", "release-dist", "executable", "Debug", "Release", "obj", "bin", "coverage",
  "test-results", "test-output", "__pycache__", ".cache", ".bun", ".npm", ".pnpm",
  ".pnpm-store", ".yarn", ".deps", ".build", ".gradle", ".nuget",
  ".mypy_cache", ".pytest_cache", ".next", ".turbo", ".vite", ".venv", "venv",
  ".vs", ".idea", "vendor", "third_party", "third-party", "terminal_history", ".hh_assets",
  ".local", ".electron", ".config", ".tmp", ".logs", "browser-profile",
]);
const blockedExtensions = new Set([
  ".exe", ".dll", ".pdb", ".obj", ".o", ".a", ".lib", ".ilk", ".exp",
  ".so", ".dylib", ".node", ".class", ".pyc", ".zip", ".7z", ".tar",
  ".gz", ".tgz", ".rar", ".msi", ".msix", ".db", ".sqlite", ".sqlite3",
  ".wal", ".log", ".tmp", ".temp", ".bak", ".dmp", ".tsbuildinfo",
  ".pdf", ".docx", ".pptx", ".xlsx", ".mp4", ".webm",
]);
const privateFiles = new Set(["configs/mcp.toml", "configs/conversation.toml", "configs/settings.toml"]);
const rootFilesExcluded = new Set([".npmrc", "acad.err"]);

function include(name, prefix, directory, size = 0) {
  const rel = prefix ? join(prefix, name) : name;
  if (directory) return !excludedDirectories.has(name)
    && !(name.startsWith(".") && prefix !== "")
    && !name.startsWith(".verify") && !name.startsWith("build-")
    && !name.startsWith("cmake-build-")
    && (prefix !== "" || rootDirectories.has(name));
  return !(prefix === "" && rootFilesExcluded.has(name))
    && !privateFiles.has(rel.replaceAll("\\", "/"))
    && !name.startsWith(".env") && !name.startsWith(".verify")
    && !blockedExtensions.has(extname(name).toLowerCase())
    && !/^\.(?:npmrc|yarnrc|DS_Store)/i.test(name)
    && size <= 20 * 1024 * 1024;
}

async function enumerate(root, strict) {
  const result = new Map();
  async function walk(dir, prefix = "") {
    for (const name of await readdir(dir)) {
      const path = join(dir, name);
      const stat = await lstat(path);
      if (stat.isSymbolicLink()) {
        // Never follow a symlink or junction in either tree.
        if (strict && include(name, prefix, stat.isDirectory(), stat.size))
          throw Error(`Unsafe link in destination: ${path}`);
        continue;
      }
      if (stat.isDirectory()) {
        if (include(name, prefix, true)) await walk(path, prefix ? join(prefix, name) : name);
        continue;
      }
      if (!stat.isFile() || !include(name, prefix, false, stat.size)) continue;
      if (!within(root, await realpath(path))) throw Error(`Path escapes tree: ${path}`);
      result.set((prefix ? join(prefix, name) : name).replaceAll("\\", "/"), path);
    }
  }
  await walk(root);
  return result;
}

const [sources, targets] = await Promise.all([enumerate(source, false), enumerate(destination, true)]);
const digest = content => createHash("sha256").update(content).digest("hex");
const changed = [], added = [], same = [], stale = [];
for (const [rel, path] of sources) {
  const target = targets.get(rel);
  if (!target) added.push(rel);
  else if (digest(await readFile(path)) !== digest(await readFile(target))) changed.push(rel);
  else same.push(rel);
}
for (const rel of targets.keys()) if (!sources.has(rel)) stale.push(rel);
added.sort(); changed.sort(); stale.sort();
const summary = { source, destination, dryRun: plan, sourceFiles: sources.size,
  unchanged: same.length, add: added.length, update: changed.length,
  staleCount: stale.length, added, changed, stale };
if (plan) { console.log(JSON.stringify(summary, null, 2)); process.exit(0); }

// Stage every new/changed file to a sibling temporary file before replacing it.
// Never touch a file outside the source-only allowlist.
for (const rel of [...added, ...changed]) {
  const target = resolve(destination, rel);
  if (!within(destination, target)) throw Error(`Unsafe destination: ${rel}`);
  await mkdir(dirname(target), { recursive: true });
  const temp = `${target}.hh-sync-${process.pid}.tmp`;
  try {
    await copyFile(sources.get(rel), temp);
    if (digest(await readFile(temp)) !== digest(await readFile(sources.get(rel))))
      throw Error(`Copy verification failed: ${rel}`);
    await rename(temp, target);
  } finally {
    await rm(temp, { force: true });
  }
}

// Existing source-only destination was created by copy_source_only.mjs.
// Remove stale exported source files only, never excluded data or directories.
for (const rel of stale) {
  const target = resolve(destination, rel);
  if (!within(destination, target)) throw Error(`Unsafe stale destination: ${rel}`);
  await rm(target);
}
const verified = await enumerate(destination, true);
if (verified.size !== sources.size) throw Error("Post-sync source file count mismatch");
for (const [rel, path] of sources) {
  const output = verified.get(rel);
  if (!output || digest(await readFile(path)) !== digest(await readFile(output)))
    throw Error(`Post-sync content mismatch: ${rel}`);
}
console.log(JSON.stringify({ ...summary, dryRun: false, verified: true }, null, 2));
