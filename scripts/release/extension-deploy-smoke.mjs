import { strict as assert } from "node:assert"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { createExtensionPackageSupport } from "../../host/desktop/src/desktop_host.extension_package.support_public.ts"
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
const previousBin = process.env.HH_EXECUTABLE_DIR
const previousPath = process.env.PATH
const previousNpm = process.env.npm_execpath
try {
  await mkdir(join(packageDir, "scripts"), { recursive: true })
  await mkdir(join(packageDir, "src"), { recursive: true })
  await writeFile(join(packageDir, "package.json"), JSON.stringify({
    name: id, private: true, type: "module",
    scripts: { build: "node scripts/build.mjs" },
  }, null, 2))
  await writeFile(join(packageDir, "src", "entry.ts"), 'export const signal: string = "NODE_DEPLOY_OK";\n')
  await writeFile(join(packageDir, "scripts", "build.mjs"), `
    import { createRequire } from "node:module";
    const compilerPath = process.env.HH_EXTENSION_ESBUILD_MODULE;
    if (!compilerPath) throw Error("Host did not provide its packaged esbuild");
    const { build } = createRequire(import.meta.url)(compilerPath);
    await build({ entryPoints: ["src/entry.ts"], bundle: true,
      format: "esm", platform: "browser", outfile: "dist/entry.js" });
  `)
  process.env.HH_EXECUTABLE_DIR = bin
  // Hide all development Node/npm paths, including npm_execpath inherited from
  // npm run. Host must choose its packaged Node/npm even when PATH is bare.
  process.env.PATH = join(process.env.SystemRoot || "C:\\Windows", "System32")
  delete process.env.npm_execpath
  const support = createExtensionPackageSupport({
    root: app,
    protocol: {
      object: value => typeof value === "object" && value !== null && !Array.isArray(value),
      error: (operation, message, data = []) =>
        ({ source: "desktop", operation, type: "validation_error", message, data, causes: [] }),
    },
    extensionCatalog: Promise.resolve({}),
    resolveExtension: async () => { throw Error("Never load a plugin during the build-only test") },
    invoke: async () => { throw Error("Never invoke plugin during the build-only test") },
  })
  await support.buildExtensionPackage(id, id)
  const artifact = await readFile(join(packageDir, "dist", "entry.js"), "utf8")
  assert.match(artifact, /NODE_DEPLOY_OK/)
  console.log(JSON.stringify({ ok: true, stagedRelease: directoryIndex < 0 ? name : stage,
    test: "agent extension built with packaged Node/npm/esbuild and no global PATH", id }))
} finally {
  if (previousBin === undefined) delete process.env.HH_EXECUTABLE_DIR
  else process.env.HH_EXECUTABLE_DIR = previousBin
  if (previousPath === undefined) delete process.env.PATH
  else process.env.PATH = previousPath
  if (previousNpm === undefined) delete process.env.npm_execpath
  else process.env.npm_execpath = previousNpm
  await rm(packageDir, { recursive: true, force: true })
}
