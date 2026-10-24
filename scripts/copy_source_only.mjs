// Export a clean source checkout without installed dependencies, build artifacts,
// release bundles, local databases, credentials, caches, or sandbox state.
// Usage: node scripts/copy_source_only.mjs --to D:\\homegrowth-harness [--dry-run]
import { cp, lstat, mkdir, readdir, realpath } from "node:fs/promises";
import { resolve, relative, dirname, join, isAbsolute, sep, extname } from "node:path";
import { fileURLToPath } from "node:url";

const source = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const targetIndex = process.argv.indexOf("--to");
if (targetIndex === -1 || !process.argv[targetIndex + 1])
  throw new Error("Usage: node scripts/copy_source_only.mjs --to <new-directory> [--dry-run]");
const destination = resolve(process.argv[targetIndex + 1]);
const dryRun = process.argv.includes("--dry-run");
if (!isAbsolute(process.argv[targetIndex + 1]))
  throw new Error("Destination must be an absolute path");
const within = (root, candidate) => {
  const r = relative(root, candidate);
  return r === "" || r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r);
};
if (within(source, destination) || within(destination, source))
  throw new Error("Destination must not be inside the source tree or contain the source tree");
try {
  await lstat(destination);
  throw new Error(`Destination already exists; refusing to overwrite: ${destination}`);
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}

const rootDirectories = new Set([
  ".github", ".githooks", "cmake", "configs", "docs", "formal_verification",
  "host", "include", "lib", "package", "plugins", "scripts", "skill", "src", "tests",
]);
const excludedDirectories = new Set([
  ".git", ".account_sandbox", ".hh_stress", "node_modules", "dist", "build",
  "build-ci", "build-lint", "release-dist", "executable", "Debug", "Release",
  "obj", "bin", "coverage", "test-results", "test-output", "__pycache__",
  ".cache", ".bun", ".npm", ".pnpm", ".pnpm-store", ".yarn", ".deps",
  ".build", ".gradle", ".nuget", ".mypy_cache", ".pytest_cache",
  ".next", ".turbo", ".vite", ".venv", "venv", ".vs", ".idea",
  "vendor", "third_party", "third-party", "terminal_history", ".hh_assets",
  ".local", ".electron", ".config", ".tmp", ".logs", "browser-profile",
]);
const blockedExtensions = new Set([
  ".exe", ".dll", ".pdb", ".obj", ".o", ".a", ".lib", ".ilk", ".exp",
  ".so", ".dylib", ".node", ".class", ".pyc", ".zip", ".7z", ".tar",
  ".gz", ".tgz", ".rar", ".msi", ".msix", ".db", ".sqlite", ".sqlite3",
  ".wal", ".log", ".tmp", ".temp", ".bak", ".dmp", ".tsbuildinfo",
  ".pdf", ".docx", ".pptx", ".xlsx", ".mp4", ".webm",
]);
const privateFiles = new Set([
  "configs/mcp.toml", "configs/conversation.toml", "configs/settings.toml",
]);
const rootFilesExcluded = new Set([".npmrc", "acad.err"]);
const maxSourceFile = 20 * 1024 * 1024;
const files = [];
const skipped = { directories: 0, files: 0, links: 0, large: 0 };
let bytes = 0;

async function inspect(path, prefix = "") {
  const info = await lstat(path);
  if (info.isSymbolicLink()) { skipped.links++; return; }
  const actual = await realpath(path);
  if (!within(source, actual)) { skipped.links++; return; }
  const name = path.split(sep).at(-1);
  const rel = prefix ? join(prefix, name) : name;
  const portable = rel.replaceAll("\\", "/");
  if (info.isDirectory()) {
    // Inside app packages, hidden folders generally contain local runtime
    // state (.local/profile/Cookies, caches, IDE state). The only root-level
    // hidden source directories intentionally admitted are .github/.githooks.
    if (excludedDirectories.has(name) || (name.startsWith(".") && prefix !== "") ||
        name.startsWith(".verify") ||
        name.startsWith("build-") || name.startsWith("cmake-build-") ||
        (!prefix && !rootDirectories.has(name))) {
      skipped.directories++; return;
    }
    for (const item of await readdir(path)) await inspect(join(path, item), rel);
  } else if (info.isFile()) {
    if ((!prefix && rootFilesExcluded.has(name)) || privateFiles.has(portable) ||
        name.startsWith(".env") || name.startsWith(".verify") ||
        blockedExtensions.has(extname(name).toLowerCase()) ||
        /^\.(?:npmrc|yarnrc|DS_Store)/i.test(name)) {
      skipped.files++; return;
    }
    if (info.size > maxSourceFile) { skipped.large++; return; }
    files.push({ path, rel, bytes: info.size });
    bytes += info.size;
  }
}

for (const entry of await readdir(source)) await inspect(join(source, entry));
files.sort((a, b) => a.rel.localeCompare(b.rel));
if (!files.length) throw new Error("No source files selected; refusing an empty export");

if (!dryRun) {
  // No merge, mirroring or deletion is performed. A partial export is left for
  // inspection if a copy fails rather than silently declaring success.
  await mkdir(destination);
  let copied = 0;
  for (const item of files) {
    const output = resolve(destination, item.rel);
    if (!within(destination, output)) throw new Error(`Unsafe output: ${item.rel}`);
    await mkdir(dirname(output), { recursive: true });
    await cp(item.path, output, { force: false, errorOnExist: true,
      preserveTimestamps: true, dereference: false });
    copied++;
    if (copied % 1000 === 0) process.stdout.write(`Copied ${copied}/${files.length} files\n`);
  }
}
const report = { source, destination, dryRun, files: files.length,
  sizeMiB: Math.round(bytes / (1024 * 1024) * 100) / 100,
  skipped, rootDirectories: [...rootDirectories].sort() };
console.log(JSON.stringify(report, null, 2));
