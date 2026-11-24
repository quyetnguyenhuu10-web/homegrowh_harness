/** Configure and build the C++ multi-call runtime INSIDE this checkout.
 * The installed per-user bin may belong to a different clone or release and
 * is never read/overwritten during a fresh-clone bootstrap.
 */
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { cp, mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

export const repository = resolve(fileURLToPath(new URL("..", import.meta.url)))
const windowsPath = path => resolve(path).replaceAll("\\", "/")

export function portableRuntimeConfig(template, bin) {
  // The committed template predates checkout-local runtimes, and records the
  // original developer's home directory. Match the installation ROLE rather
  // than a particular username; never rewrite an arbitrary file path.
  let rewritten = template.replaceAll(
    /[A-Za-z]:\/Users\/[^/'"\r\n]+\/AppData\/Local\/Programs\/Homegrowh Harness\/bin\//g,
    windowsPath(bin) + "/")
  // A checkout may live on any Windows volume, not just the original C:/ or
  // D:/. Admit that checkout's directory without granting a new entire drive.
  const checkoutRoot = windowsPath(dirname(bin))
  rewritten = rewritten.replace(/^(read_execute_roots\s*=\s*\[)([^\r\n\]]*)(\])/m,
    (_line, begin, paths, end) => `${begin}${paths}, ${JSON.stringify(checkoutRoot)}${end}`)
  if (/[A-Za-z]:\/Users\/[^/'"\r\n]+\/AppData\/Local\/Programs\/Homegrowh Harness\/bin\//.test(rewritten))
    throw Error("Native config still references an installed user runtime")
  if (!rewritten.includes(windowsPath(bin) + "/homegrowth_harness.exe"))
    throw Error("Runtime template is missing the native multi-call locator")
  return rewritten
}

export function portableModelSettings(template, root) {
  // Models are configuration, not an authority to launch code from the
  // developer's original checkout. Keep provider selections intact while
  // substituting only the project-owned fixture/compaction paths.
  return template.replaceAll(/D:\/homegrowh_harness(?=\/)/g, windowsPath(root))
}

export async function generateLocalRuntime({ root = repository } = {}) {
  root = resolve(root)
  const directory = join(root, ".local")
  const bin = join(root, "executable")
  await mkdir(directory, { recursive: true })
  const runtime = portableRuntimeConfig(await readFile(join(root, "configs/runtimev2.toml"), "utf8"), bin)
  const runtimePath = join(directory, "runtimev2.toml")
  await writeFile(runtimePath, runtime)
  // The Desktop clone is an explicit deployment. Its two backend locators
  // are separate, even when Native's deployment policy is compatible.
  const rootRuntimePath = join(directory, "runtime-root.toml")
  const chatRuntimePath = join(directory, "runtime-chat.toml")
  await writeFile(rootRuntimePath, runtime)
  const chatRuntime = runtime.replaceAll("../package/tools/src/", "../workspace-backend/standalone/assets/tools/")
  await writeFile(chatRuntimePath, chatRuntime)
  const settingsPath = join(root, "configs/settings.toml")
  if (existsSync(settingsPath) && !existsSync(join(directory, "settings.toml")))
    await writeFile(join(directory, "settings.toml"),
      portableModelSettings(await readFile(settingsPath, "utf8"), root))
  for (const file of ["providers.toml"]) {
    const from = join(root, "configs", file)
    if (existsSync(from) && !existsSync(join(directory, file)))
      await cp(from, join(directory, file))
  }
  return { runtimePath, rootRuntimePath, chatRuntimePath, bin }
}

async function command(args, root, env) {
  console.log("[Setup/Native] cmake " + args.join(" "))
  await new Promise((done, fail) => {
    const child = spawn("cmake", args, { cwd: root, env, stdio: "inherit", windowsHide: true })
    child.once("error", cause => fail(Error("CMake not available. Install CMake and a Windows C++ compiler: " + cause.message)))
    child.once("exit", (code, signal) => code === 0 ? done()
      : fail(Error(`CMake ${args[0] === "--build" ? "build" : "configure"} failed with ${code ?? signal}; `
        + "inspect the first CMake/MSBuild error above (compiler, dependency or asset staging)")))
  })
}

export async function buildLocalNative({ root = repository, env = process.env,
  execute = command } = {}) {
  root = resolve(root)
  if (process.platform !== "win32")
    throw Error("Homegrowth Desktop Native bootstrap currently requires Windows")
  const { bin, runtimePath } = await generateLocalRuntime({ root })
  // The regular build/ is the production tree, which may point at a
  // per-user install. Keep the clone CMake cache and products separate.
  const cwd = join(root, "build-checkout")
  // Explicit configure always runs first. Disable Visual Studio's automatic
  // per-project ZERO_CHECK regeneration: concurrent try_compile invocations
  // from independent projects race for vc143.pdb during a pristine build.
  await execute(["-S", root, "-B", cwd, "-DHH_USE_REPOSITORY_EXECUTABLE_DIR=ON",
    "-DHH_PACKAGE_RUNTIME_TOOLS=ON", "-DHH_BUILD_TESTS=OFF",
    "-DCMAKE_SUPPRESS_REGENERATION=ON"], root, env)
  await execute(["--build", cwd, "--config", "Release", "--target", "harness_all",
    "--parallel", "1"], root, env)
  // `harness_all` compiles job_owner as a standalone diagnostic into Debug/.
  // The Desktop launcher needs the SAME trusted binary under its dedicated
  // job_owner_host.exe filename in this checkout's executable directory.
  // Do not copy any pre-existing globally installed Job Owner.
  const ownerSource = join(root, "Debug", "job_owner.exe")
  if (!existsSync(ownerSource))
    throw Error("CMake did not build Debug/job_owner.exe from this checkout")
  await cp(ownerSource, join(bin, "job_owner_host.exe"), { force: true })
  const required = ["homegrowth_harness.exe", "job_owner_host.exe", "node/node.exe"]
  for (const name of required)
    if (!existsSync(join(bin, name)))
      throw Error(`Native build did not produce ${join(bin, name)}`)
  console.log("[Setup/Native] Local runtime ready: " + bin)
  return { bin, runtimePath }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length > 2) throw Error("Usage: node scripts/native-bootstrap.mjs")
  await buildLocalNative()
}
