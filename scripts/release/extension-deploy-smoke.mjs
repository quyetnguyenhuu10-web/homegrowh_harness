import { strict as assert } from "node:assert"
import { randomUUID, randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { createServer } from "node:http"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { sourceRoot } from "./audit.mjs"

// Exercise the actual Host deploy build owner using only the tools packaged
// in a staged Windows release. No global Node/npm/Bun, network or modification
// of an installed user's profile. This is a separate test from Host approval.
const index = process.argv.indexOf("--name")
const name = index < 0 ? "win-x64-portable" : process.argv[index + 1]
const directoryIndex = process.argv.indexOf("--directory")
if (directoryIndex < 0 && !/^[a-z0-9][a-z0-9-]{0,63}$/.test(name))
  throw Error("Invalid staged release name")
const stage = directoryIndex < 0 ? resolve(sourceRoot, "build/release-dist", name)
  : resolve(process.argv[directoryIndex + 1] || "")
const offset = relative(resolve(sourceRoot, "build/release-dist"), stage)
if (!offset || offset === ".." || offset.startsWith(".." + sep) || isAbsolute(offset))
  throw Error("Agent build smoke must target an isolated build/release-dist stage or test installation")
const app = join(stage, "resources", "app")
const bin = join(stage, "resources", "runtime", "bin")
const compiler = join(app, "node_modules", "esbuild", "lib", "main.js")
const npm = join(bin, "node", "node_modules", "npm", "bin", "npm-cli.js")
const node = join(bin, "node", "node.exe")
for (const entry of [compiler, npm, node]) assert.ok(existsSync(entry), `Missing packaged build asset: ${entry}`)

const id = "agent-node-smoke-" + randomUUID().slice(0, 8)
const packageDir = join(app, "plugins", id)
assert.ok(!existsSync(packageDir), "Refusing to overwrite an extension")
const host = join(app, "bin/hh-host-runtime.exe")
const worker = join(app, "host/runtime/runtime/execution_worker.mjs")
for (const entry of [host, worker]) assert.ok(existsSync(entry), `Missing packaged Host artifact: ${entry}`)
const fixture = await mkdtemp(resolve(sourceRoot, "build/release-dist/.host-deploy-smoke-"))
const profile = join(fixture, "profile")
const token = randomBytes(32).toString("hex")
const extensionToken = randomBytes(32).toString("hex")
let agentUrl = null, reserveCount = 0, registrationCount = 0, child, exited
const mock = createServer(async (req, res) => {
  try {
    assert.equal(req.method, "POST")
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks))
    if (req.url === "/v1/extension/host") {
      assert.equal(req.headers.authorization, "Bearer " + extensionToken)
      if (body.url !== null) {
        assert.match(body.url, /^http:\/\/127\.0\.0\.1:[1-9][0-9]*\/extension-control$/)
        registrationCount++
      }
      agentUrl = body.url
    } else if (req.url === "/v1/models") {
      assert.equal(body.request.method, "models_reserve")
      reserveCount++
    } else throw Error("Unexpected mock Workspace call")
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ value: true, error: null }))
  } catch (cause) {
    res.writeHead(400, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ value: null, error: { message: cause.message } }))
  }
})
try {
  await mkdir(profile, { recursive: true })
  await writeFile(join(profile, "extensions-installed.json"), '{"version":1,"installed":[]}\n')
  await mkdir(join(packageDir, "scripts"), { recursive: true })
  await mkdir(join(packageDir, "src"), { recursive: true })
  await writeFile(join(packageDir, "package.json"), JSON.stringify({
    name: id, private: true, type: "module",
    scripts: { build: "node scripts/build.mjs" },
  }, null, 2))
  await writeFile(join(packageDir, "extension.toml"), [
    "version=1", "[[extension]]", `id="${id}"`, 'name="Build Probe"', 'version="1.0"',
    'description="Isolated build probe"', 'icon="package"', 'location="Right Panel"',
    'capability="panel.sample"', 'view="right.panel"', 'logic="process"',
    'process_entry="dist/plugin.cjs"', 'process_order="serial"', 'script="entry.js"', 'style="entry.css"',
  ].join("\n") + "\n")
  await writeFile(join(packageDir, "plugin.json"), JSON.stringify({
    id, execution: { entry: "./dist/plugin.cjs" }, capabilities: { provides: [{ capability: "panel.sample" }] }
  }))
  await writeFile(join(packageDir, "src", "entry.ts"), 'export const signal: string = "NODE_DEPLOY_OK";\n')
  await writeFile(join(packageDir, "scripts", "build.mjs"), `
    import { createRequire } from "node:module";
    import { writeFile } from "node:fs/promises";
    const compilerPath = process.env.HH_EXTENSION_ESBUILD_MODULE;
    if (!compilerPath) throw Error("Host did not provide its packaged esbuild");
    if (process.env.HH_HOST_RUNTIME_TOKEN || process.env.HH_CHAT_EXTENSION_HOST_TOKEN)
      throw Error("Host granted build script private control credentials");
    const { build } = createRequire(import.meta.url)(compilerPath);
    await build({ entryPoints: ["src/entry.ts"], bundle: true,
      format: "esm", platform: "browser", outfile: "dist/entry.js" });
    await writeFile("dist/entry.css", "");
    await writeFile("dist/plugin.cjs", "// build-only probe; never installed");
  `)
  await new Promise((done, fail) => mock.once("error", fail).listen(0, "127.0.0.1", done))
  const environment = { ...process.env, HH_EXECUTABLE_DIR: bin,
    PATH: join(process.env.SystemRoot || "C:\\Windows", "System32"),
    HH_HOST_RUNTIME_TOKEN: token, HH_CHAT_EXTENSION_HOST_TOKEN: extensionToken }
  for (const name of ["npm_execpath", "NODE_PATH", "NODE_OPTIONS", "ELECTRON_RUN_AS_NODE", "HH_HOST_RUNTIME_WEB_TOKEN"])
    delete environment[name]
  child = spawn(host, ["--root", app, "--node", node, "--worker-script", worker,
    "--runtime-config", join(stage, "resources/runtime/configs/runtimev2.toml"),
    "--profile", profile, "--chat-model-url", `http://127.0.0.1:${mock.address().port}/v1/models`],
    { cwd: app, env: environment, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] })
  let errors = ""
  child.stderr.on("data", bytes => { errors = (errors + bytes).slice(-16000) })
  child.stdin.on("error", () => {})
  exited = new Promise(done => {
    child.once("error", error => done({ error: error.message }))
    child.once("exit", (code, signal) => done({ code, signal }))
  })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  let timer
  const ready = new Promise((done, fail) => {
    timer = setTimeout(() => fail(Error("Rust Host readiness deadline")), 30000)
    lines.on("line", line => {
      let frame
      try { frame = JSON.parse(line) } catch { return }
      if (frame.type === "host_runtime_ready") done(frame)
    })
    void exited.then(status => fail(Error("Rust Host exited: " + JSON.stringify(status) + ": " + errors)))
  })
  try { await ready } finally { clearTimeout(timer) }
  assert.equal(registrationCount, 1)
  assert.equal(reserveCount, 1)
  assert.ok(agentUrl)
  const receipt = await fetch(agentUrl, { method: "POST", redirect: "error", signal: AbortSignal.timeout(45000),
    headers: { "Authorization": "Bearer " + extensionToken, "Content-Type": "application/json" },
    body: JSON.stringify({ method: "deploy", extensionId: id, install: false }) })
  assert.equal(receipt.status, 200)
  const packet = await receipt.json()
  assert.equal(packet.error, null, JSON.stringify(packet.error))
  assert.equal(packet.value.published, true)
  assert.equal(packet.value.installed, false)
  const artifact = await readFile(join(packageDir, "dist", "entry.js"), "utf8")
  assert.match(artifact, /NODE_DEPLOY_OK/)
  child.stdin.end()
  const shutdownDeadline = setTimeout(() => child.kill(), 8000)
  let status
  try { status = await exited } finally { clearTimeout(shutdownDeadline) }
  assert.equal(status.code, 0, errors)
  assert.equal(agentUrl, null, "Rust Host must detach from Workspace")
  console.log(JSON.stringify({ ok: true, stagedRelease: directoryIndex < 0 ? name : stage,
    test: "packaged Rust Host builds extension using bundled Node/npm/esbuild against isolated mock Workspace", id }))
} finally {
  if (child) {
    child.stdin.end()
    const kill = setTimeout(() => child.kill(), 5000)
    try { await exited } finally { clearTimeout(kill) }
  }
  mock.closeAllConnections()
  if (mock.listening) await new Promise(done => mock.close(done))
  await rm(packageDir, { recursive: true, force: true })
  await rm(fixture, { recursive: true, force: true })
}
