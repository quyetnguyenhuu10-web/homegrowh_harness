import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const mode = process.argv[2] ?? "format-changed";
const modes = ["configure", "format-changed", "format-all", "tidy-changed", "tidy-all"];
if (!modes.includes(mode)) {
  console.error(`Usage: node scripts/quality/cpp_tools.mjs <${modes.join("|")}>`);
  process.exit(2);
}
const nativeDirs = ["lib/", "package/"];
const cpp = /\.(?:c|cc|cpp|cxx|h|hpp|hh|hxx)$/i;
const sources = /\.(?:c|cc|cpp|cxx)$/i;

function command(name, args, cwd = root, options = {}) {
  return spawnSync(name, args, { cwd, encoding: "utf8", windowsHide: true,
    timeout: options.timeout ?? 180_000, maxBuffer: 8 * 1024 * 1024,
    env: options.env ?? process.env, windowsVerbatimArguments: options.verbatim ?? false });
}
function pathInRepository(name) {
  const file = path.resolve(root, name);
  return file.startsWith(root + path.sep) && fs.existsSync(file) &&
    fs.statSync(file).isFile();
}
function tracked() {
  const found = command("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  if (found.status !== 0) throw new Error(`git ls-files failed: ${found.stderr}`);
  return found.stdout.split("\0").filter(Boolean);
}
function changed() {
  let args = ["diff", "--name-only", "-z", "HEAD", "--"];
  if (process.env.GITHUB_ACTIONS) {
    const base = process.env.GITHUB_BASE_REF;
    const ancestor = base
      ? command("git", ["merge-base", "HEAD", "origin/" + base])
      : command("git", ["rev-parse", "HEAD^"]);
    if (ancestor.status === 0 && ancestor.stdout.trim()) {
      args = ["diff", "--name-only", "-z", ancestor.stdout.trim(), "HEAD", "--"];
    } else {
      // Initial commits and shallow history must not silently skip C++ files.
      return tracked();
    }
  }
  const diff = command("git", args);
  if (diff.status !== 0) throw new Error(`git diff failed: ${diff.stderr}`);
  const untracked = command("git", ["ls-files", "-z", "--others", "--exclude-standard"]);
  if (untracked.status !== 0) throw new Error(`git untracked failed: ${untracked.stderr}`);
  return [...new Set([...diff.stdout.split("\0"), ...untracked.stdout.split("\0")].filter(Boolean))];
}
function fileList(all, includeHeaders) {
  return (all ? tracked() : changed()).filter((name) =>
    nativeDirs.some((dir) => name.replaceAll("\\", "/").startsWith(dir)) &&
    (includeHeaders ? cpp : sources).test(name) && pathInRepository(name)).sort();
}
function candidateTools(name) {
  const rootName = process.platform === "win32" ? name + ".exe" : name;
  const venv = path.join(root, "build", "lint", ".venv",
    process.platform === "win32" ? "Scripts" : "bin", rootName);
  const selected = process.env[name === "clang-tidy" ? "HH_CLANG_TIDY" : "HH_CLANG_FORMAT"];
  if (process.platform !== "win32") return [selected, venv, name].filter(Boolean);
  const rootVS = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const candidates = [selected, venv, name].filter(Boolean);
  for (const year of ["2022", "2019"]) {
    for (const edition of ["Community", "Professional", "Enterprise", "BuildTools"]) {
      candidates.push(path.join(rootVS, "Microsoft Visual Studio", year, edition,
        "VC", "Tools", "Llvm", "x64", "bin", name + ".exe"));
    }
  }
  candidates.push(path.join(process.env.ProgramFiles || "C:\\Program Files", "LLVM", "bin", name + ".exe"));
  return candidates;
}
function findTool(name) {
  for (const candidate of candidateTools(name)) {
    if (!candidate.includes(path.sep) || fs.existsSync(candidate)) {
      const run = command(candidate, ["--version"], root, { timeout: 10000 });
      const output = `${run.stdout ?? ""}${run.stderr ?? ""}`;
      const version = output.match(/(?:version|LLVM version)\s*(\d+)\./i);
      if (run.status === 0 && Number(version?.[1]) >= 19) return candidate;
    }
  }
  throw new Error(`${name} >= 19 not found. Run npm run lint:cpp:install for pinned isolated LLVM tools.`);
}

function configure() {
  const args = ["--preset", "lint-analysis"];
  const cached = path.join(root, "build", "_deps");
  for (const name of ["nlohmann_json", "cli11", "curl", "cpr", "tomlplusplus"]) {
    const source = path.join(cached, name + "-src");
    if (fs.existsSync(source)) args.push(`-DFETCHCONTENT_SOURCE_DIR_${name.toUpperCase()}=${source}`);
  }
  if (process.platform === "win32" && !process.env.VSCMD_ARG_TGT_ARCH) {
    const rootVS = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    let setup;
    for (const year of ["2022", "2019"]) {
      for (const edition of ["Community", "Professional", "Enterprise", "BuildTools"]) {
        const candidate = path.join(rootVS, "Microsoft Visual Studio", year, edition,
          "Common7", "Tools", "VsDevCmd.bat");
        if (fs.existsSync(candidate) && !setup) setup = candidate;
      }
    }
    if (!setup) throw new Error("Visual Studio developer environment not found; run from Developer Command Prompt");
    const ninja = path.resolve(setup, "../../IDE/CommonExtensions/Microsoft/CMake/Ninja/ninja.exe");
    if (fs.existsSync(ninja)) args.push(`-DCMAKE_MAKE_PROGRAM=${ninja}`);
    const run = command("cmd.exe", ["/d", "/c",
      `call "${setup}" -arch=amd64 -host_arch=amd64 >nul && cmake ${args.map((a) => `"${a}"`).join(" ")}`],
      root, { timeout: 300_000, verbatim: true });
    process.stdout.write(run.stdout);
    process.stderr.write(run.stderr);
    return run.status ?? 1;
  }
  const run = command("cmake", args, root, { timeout: 300_000 });
  process.stdout.write(run.stdout);
  process.stderr.write(run.stderr);
  return run.status ?? 1;
}

function format(all) {
  const executable = findTool("clang-format");
  const files = fileList(all, true);
  let invalid = 0;
  for (const file of files) {
    const run = command(executable, ["--dry-run", "--Werror", "--style=file", file], root, { timeout: 30_000 });
    if (run.status !== 0) {
      invalid++;
      if (invalid <= 30) console.error(`FORMAT ${file}: ${(run.stderr || run.stdout).trim().slice(0, 220)}`);
    }
  }
  console.log(`Clang-Format: ${files.length} files checked, ${invalid} files need formatting (${all ? "full" : "working-tree"} scope)`);
  if (invalid) process.exitCode = 1;
}

function tidy(all) {
  const executable = findTool("clang-tidy");
  const database = path.join(root, "build", "lint", "compile_commands.json");
  if (!fs.existsSync(database)) {
    throw new Error("Missing build/lint/compile_commands.json; run npm run lint:cpp:configure first");
  }
  const compileEntries = JSON.parse(fs.readFileSync(database, "utf8"));
  const compiled = new Set(compileEntries.map((entry) =>
    path.normalize(path.resolve(entry.directory, entry.file)).toLowerCase()));
  // Sources for the opposite OS are intentionally absent from the platform's
  // compilation database; do not invoke clang-tidy on an invalid platform.
  const files = fileList(all, false).filter((file) =>
    compiled.has(path.normalize(path.resolve(root, file)).toLowerCase()));
  let failed = 0;
  for (const file of files) {
    const run = command(executable, ["-p", "build/lint", "--quiet", "--warnings-as-errors=*", file],
      root, { timeout: 120_000 });
    if (run.status !== 0) {
      failed++;
      console.error(`TIDY ${file}: ${(run.stdout + run.stderr).slice(0, 1800)}`);
    }
  }
  console.log(`Clang-Tidy: ${files.length} translation units, ${failed} failures (${all ? "full" : "working-tree"} scope)`);
  if (failed) process.exitCode = 1;
}

try {
  if (mode === "configure") process.exitCode = configure();
  else if (mode.startsWith("format")) format(mode === "format-all");
  else tidy(mode === "tidy-all");
} catch (error) {
  console.error(`C++ lint infrastructure failure: ${error.message}`);
  process.exitCode = 1;
}
