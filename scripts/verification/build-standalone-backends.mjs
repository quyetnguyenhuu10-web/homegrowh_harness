// Reproducible whole-owner clean-source build/test evidence for A01/A02/A09/A11.
// node scripts/verification/build-standalone-backends.mjs <new-output-dir> [root|chat|both]
// The output must be outside the source checkout; no previous targets are reused.
import { spawn, execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { createWriteStream } from "node:fs"
import { copyFile, lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { finished } from "node:stream/promises"

const checkout = await realpath(fileURLToPath(new URL("../../", import.meta.url)))
const git = (...args) => execFileSync("git", args, { cwd: checkout, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 })
const commonGitDir = await realpath(git("rev-parse", "--path-format=absolute", "--git-common-dir").trim())
const monorepo = dirname(commonGitDir)
const sha = async path => createHash("sha256").update(await readFile(path)).digest("hex")
const inside = (base, path) => {
  const rel = relative(base, path)
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep))
}
const args = process.argv.slice(2)
if (args.length < 1 || args.length > 2 || !["root", "chat", "both"].includes(args[1] ?? "both"))
  throw Error("Usage: build-standalone-backends.mjs <new-output-dir> [root|chat|both]")
const output = resolve(args[0])
const parent = await realpath(dirname(output))
const outside = path => !inside(checkout, path) && !inside(monorepo, path)
if (!outside(join(parent, relative(dirname(output), output))))
  throw Error("Evidence directory must be outside source checkout and main repository")
await mkdir(output) // fail closed on existing output
const out = await realpath(output)
if (!outside(out)) throw Error("Evidence directory resolves inside source checkout or main repository")
const owners = {
  root: { prefix: "session-backend", manifestPath: "Cargo.toml", binary: "hh-root-transport-g4" },
  chat: { prefix: "workspace-backend", manifestPath: "Cargo.toml", binary: "hh-chat-backend" },
}
const selection = args[1] === "both" || !args[1] ? Object.keys(owners) : [args[1]]
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !name.toUpperCase().startsWith("HH_") &&
  !["CARGO_TARGET_DIR", "CARGO_BUILD_TARGET_DIR", "RUSTFLAGS", "CARGO_ENCODED_RUSTFLAGS",
    "RUSTC_WRAPPER", "RUSTC_WORKSPACE_WRAPPER", "RUSTC", "RUSTDOC", "CARGO_MANIFEST_DIR"].includes(name.toUpperCase())))
const provenance = { checkout, base: git("rev-parse", "HEAD").trim(), status: git("status", "--porcelain", "--untracked-files=all"),
  cargo: execFileSync("cargo", ["--version"], { env, encoding: "utf8" }).trim() }
await writeFile(join(out, "provenance.json"), JSON.stringify(provenance, null, 2))
await writeFile(join(out, "candidate.diff"), git("diff", "--binary", "HEAD"))

// Freeze both complete Rust owner trees before any compilation. The separately
// delivered UI/SDK is not needed to build either backend.
const frozen = []
for (const name of selection) {
  const { prefix, manifestPath, binary } = owners[name]
  const packageRoot = await realpath(join(checkout, prefix))
  const dir = join(out, name)
  const source = join(dir, "source")
  const target = join(dir, "target")
  await mkdir(source, { recursive: true })
  const entries = [...new Set(git("ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", prefix)
    .split("\0").filter(Boolean))].sort()
  const manifest = []
  for (const entry of entries) {
    const from = join(checkout, entry)
    const physical = await realpath(from)
    const info = await lstat(from)
    if (!info.isFile() || info.isSymbolicLink() || !inside(packageRoot, physical) ||
        relative(packageRoot, physical) !== relative(packageRoot, from))
      throw Error("Source closure contains an escaping or linked file: " + entry)
    const rel = relative(packageRoot, from)
    const destination = join(source, rel)
    await mkdir(dirname(destination), { recursive: true })
    const digest = await sha(from)
    await copyFile(from, destination)
    if (await sha(destination) !== digest) throw Error("Source changed while copying: " + entry)
    manifest.push({ path: rel.split(sep).join("/"), bytes: info.size, sha256: digest })
  }
  const lockPath = manifestPath.replace(/Cargo\.toml$/, "Cargo.lock")
  if (!manifest.some(f => f.path === manifestPath) || !manifest.some(f => f.path === lockPath))
    throw Error("Manifest or lockfile missing: " + name)
  await writeFile(join(dir, "source-manifest.json"), JSON.stringify(manifest, null, 2))
  // A fresh repo, not a worktree whose gitdir resolves to the monorepo.
  execFileSync("git", ["init", "-q", source], { cwd: out, env, stdio: "inherit" })
  frozen.push({ name, source, target, dir, binary, manifest, manifestPath })
}

let failed = false
for (const { name, source, target, dir, binary, manifest, manifestPath } of frozen) {
  const cargoManifest = join(source, manifestPath)
  const metadataCommand = ["metadata", "--locked", "--format-version", "1", "--manifest-path", cargoManifest]
  const metadata = JSON.parse(execFileSync("cargo", metadataCommand, { cwd: source, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }))
  await writeFile(join(dir, "cargo-metadata.json"), JSON.stringify(metadata, null, 2))
  for (const pkg of metadata.packages) {
    if (pkg.source !== null) continue // declared external Cargo dependency
    const actual = await realpath(pkg.manifest_path)
    if (!inside(source, actual) || !manifest.some(f => f.path === relative(source, actual).split(sep).join("/")))
      throw Error("Local Cargo dependency outside frozen owner closure: " + pkg.manifest_path)
  }
  if (!inside(source, await realpath(metadata.workspace_root)))
    throw Error("Cargo workspace escapes frozen owner closure: " + metadata.workspace_root)
  const command = ["build", "--locked", "--release", "--manifest-path", cargoManifest, "--target-dir", target]
  await writeFile(join(dir, "command.json"), JSON.stringify({ command: ["cargo", ...command], cwd: source }, null, 2))
  const log = createWriteStream(join(dir, "build.log"), { flags: "wx" })
  const child = spawn("cargo", command, { cwd: source, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
  child.stdout.on("data", chunk => { log.write(chunk); process.stdout.write(chunk) })
  child.stderr.on("data", chunk => { log.write(chunk); process.stderr.write(chunk) })
  const result = await new Promise(resolve => {
    child.once("error", error => resolve({ error: error.message }))
    child.once("close", (code, signal) => resolve({ code, signal }))
  })
  log.end()
  await finished(log)
  for (const file of manifest)
    if (await sha(join(source, file.path)) !== file.sha256) throw Error("Build mutated frozen source: " + file.path)
  const binaryName = binary + (process.platform === "win32" ? ".exe" : "")
  const executable = join(dir, "release", binaryName)
  if (result.code === 0) {
    // Test feature unification can relink target/release; retain the actual
    // pre-test release artifact for physical runtime acceptance.
    await mkdir(dirname(executable))
    await copyFile(join(target, "release", binaryName), executable)
  }
  const evidence = { owner: name, ...result, files: manifest.length, executable: result.code === 0 ? executable : null,
    sha256: result.code === 0 ? await sha(executable) : null }
  await writeFile(join(dir, "result.json"), JSON.stringify(evidence, null, 2))
  console.log(JSON.stringify(evidence))
  failed ||= result.code !== 0
  if (result.code !== 0) continue
  const testCommand = ["test", "--locked", "--release", "--manifest-path", cargoManifest, "--target-dir", target]
  await writeFile(join(dir, "test-command.json"), JSON.stringify({ command: ["cargo", ...testCommand], cwd: source }, null, 2))
  const testLog = createWriteStream(join(dir, "test.log"), { flags: "wx" })
  const test = spawn("cargo", testCommand, { cwd: source, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
  test.stdout.on("data", chunk => { testLog.write(chunk); process.stdout.write(chunk) })
  test.stderr.on("data", chunk => { testLog.write(chunk); process.stderr.write(chunk) })
  const testResult = await new Promise(resolve => {
    test.once("error", error => resolve({ error: error.message }))
    test.once("close", (code, signal) => resolve({ code, signal }))
  })
  testLog.end()
  await finished(testLog)
  await writeFile(join(dir, "test-result.json"), JSON.stringify(testResult, null, 2))
  for (const file of manifest)
    if (await sha(join(source, file.path)) !== file.sha256) throw Error("Tests mutated frozen source: " + file.path)
  if (await sha(executable) !== evidence.sha256) throw Error("Frozen release binary changed during tests")
  failed ||= testResult.code !== 0
}
if (failed) process.exitCode = 1
