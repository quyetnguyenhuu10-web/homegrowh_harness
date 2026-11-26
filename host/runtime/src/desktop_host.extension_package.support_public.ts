import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { readFile, realpath, stat } from "node:fs/promises"
import { delimiter, isAbsolute, relative, resolve, sep } from "node:path"
import type { ExtensionSpec } from "./extension_catalog.owner.js"
import type { createExtensionCatalog } from "./extension_catalog.owner.js"

/** Owns package validation, publication integrity and package build operations.
 * Lifecycle of running extension instances stays in the Host, not this unit.
 */
export function createExtensionPackageSupport<ExtensionHandle extends {
  readonly manifest: { readonly id: string }
  readonly apis: readonly { readonly name: string }[]
}>(deps: {
  root: string
  protocol: {
    error(operation: string, message: string, data?: unknown[]): unknown
    object(value: unknown): value is Record<string, unknown>
  }
  extensionCatalog: ReturnType<typeof createExtensionCatalog>
  resolveExtension: (spec: ExtensionSpec) => Promise<ExtensionHandle>
  invoke: (plugin: ExtensionHandle, name: string, input: Record<string, unknown>) => Promise<unknown>
}) {
  const { root, extensionCatalog, resolveExtension, invoke } = deps
  const { error, object } = deps.protocol
  async function validateExtensionInstall(spec: ExtensionSpec, stagedHandle?: ExtensionHandle) {
    const packageDirectory = spec.directory ?? spec.id
    if (spec.capability === "models.register") {
      const manifestPath = resolve(root, "plugins", packageDirectory, "plugin.json")
      const manifest: unknown = JSON.parse(await readFile(manifestPath, "utf8"))
      if (!object(manifest) || manifest.id !== spec.id || !object(manifest.capabilities)
        || !Array.isArray(manifest.capabilities.provides)
        || !manifest.capabilities.provides.some(item => object(item) && item.capability === spec.capability))
        throw error("extension_install", "Model extension does not provide the declared capability",
          [{ extensionId: spec.id, capability: spec.capability }])
      if (!spec.modelPrefixes?.length || !spec.requestedApis?.includes("chat_workspace.models.register"))
        throw error("extension_install", "Model extension has no approved registration request")
    }
    if (spec.view === "right.panel" && (!spec.script || !spec.style))
      throw error("extension_install", "Panel extension has no UI assets")
    const handle = stagedHandle ?? await resolveExtension(spec)
    for (const file of spec.view === "right.panel" ? [spec.script!, spec.style!] : []) {
      const asset = resolve(root, "plugins", packageDirectory, "dist", file)
      if (!(await stat(asset).catch(() => null))?.isFile())
        throw error("extension_install", "Extension adapter asset is missing", [
          { extensionId: spec.id, asset },
        ])
    }
    if (handle.manifest.id !== spec.id)
      throw error("extension_install", "Extension provider ID mismatch", [
        { expected: spec.id, actual: handle.manifest.id },
      ])
    if (!handle.apis.some(api => api.name === "uninstall"))
      throw error("extension_install", "Extension must declare the uninstall API",
        [{ extensionId: spec.id }])
    const descriptor = await invoke(handle, "describe", {})
    if (!object(descriptor) || descriptor.pluginId !== spec.id)
      throw error("extension_install", "Extension descriptor does not match its declaration", [
        { extensionId: spec.id },
      ])
  }

  /** The generated package lives in the approved plugins root. Symlinks must
   * never let the Host read/execute a package outside that root. */
  async function readGeneratedExtension(id: string, checkAssets = true) {
    const pluginsRoot = await realpath(resolve(root, "plugins"))
    const packageDirectory = await realpath(resolve(root, "plugins", id))
    const offset = relative(pluginsRoot, packageDirectory)
    if (!offset || offset === ".." || offset.startsWith(".." + sep) || isAbsolute(offset))
      throw error("extension_deploy", "Extension package escapes plugins directory", [{ id }])
    const declaration = resolve(packageDirectory, "extension.toml")
    const descriptorPath = await realpath(declaration)
    const sourceOffset = relative(packageDirectory, descriptorPath)
    if (sourceOffset !== "extension.toml")
      throw error("extension_deploy", "Extension declaration is not a package-owned file", [{ id }])
    const toml = await readFile(descriptorPath, "utf8")
    const manifest: unknown = JSON.parse(await readFile(resolve(packageDirectory, "plugin.json"), "utf8"))
    const catalog = await extensionCatalog
    const spec = catalog.previewPublication(id, toml)
    if (!object(manifest) || manifest.id !== id || !object(manifest.execution)
      || !object(manifest.capabilities) || !Array.isArray(manifest.capabilities.provides)
      || !manifest.capabilities.provides.some(provider => object(provider)
        && provider.capability === spec.capability))
      throw error("extension_deploy", "Published extension manifest identity or capability mismatch", [{ id }])
    if (spec.logicMode === "process" &&
      manifest.execution.entry !== spec.processEntry && manifest.execution.entry !== `./${spec.processEntry}`)
      throw error("extension_deploy", "Published process entry disagrees with manifest", [{ id }])
    for (const file of checkAssets && spec.view === "right.panel" ? [spec.script!, spec.style!] : []) {
      if (!(await stat(resolve(packageDirectory, "dist", file)).catch(() => null))?.isFile())
        throw error("extension_deploy", "Published extension is missing its UI assets", [{ id, file }])
    }
    return { catalog, spec, toml, packageDirectory }
  }

  async function buildExtensionPackage(extensionId: string, packageName: string) {
    const pluginsRoot = await realpath(resolve(root, "plugins"))
    const directory = await realpath(resolve(pluginsRoot, packageName))
    const offset = relative(pluginsRoot, directory)
    if (!offset || offset === ".." || offset.startsWith(".." + sep) || isAbsolute(offset))
      throw error("extension_build", "Extension build directory escapes plugins root", [{ extensionId }])
    const manifest: unknown = JSON.parse(await readFile(resolve(directory, "package.json"), "utf8"))
    if (!object(manifest) || !object(manifest.scripts) ||
      typeof manifest.scripts.build !== "string" || !manifest.scripts.build.trim())
      throw error("extension_build", "Extension package has no build script", [{ extensionId }])
    // An installed Desktop owns a bundled Node distribution, including npm.
    // Never depend on the user's global npm, Node, Bun or PATH. npm's JS entry
    // can be invoked without cmd.exe/shell quoting, and its child build scripts
    // find the same packaged node/npm binaries via the prefixed PATH.
    const runtimeBin = process.env.HH_EXECUTABLE_DIR
    const nodeDirectory = runtimeBin ? resolve(runtimeBin, "node") : null
    const nodeExecutable = nodeDirectory ? resolve(nodeDirectory, "node.exe") : null
    const bundledNpmCli = nodeDirectory ? resolve(nodeDirectory, "node_modules/npm/bin/npm-cli.js") : null
    if (runtimeBin && (!nodeExecutable || !bundledNpmCli ||
        !existsSync(nodeExecutable) || !existsSync(bundledNpmCli)))
      throw error("extension_build", "Packaged Node/npm runtime is missing", [{ extensionId }])
    const npmCli = bundledNpmCli ?? process.env.npm_execpath
    const explicitNpm = !!nodeExecutable || !!(npmCli && existsSync(npmCli))
    const executable = nodeExecutable ?? (explicitNpm ? process.execPath : "npm")
    const arguments_ = explicitNpm ? [npmCli!, "run", "build"] : ["run", "build"]
    const packagedCompiler = resolve(root, "node_modules/esbuild/lib/main.js")
    const developmentCompiler = resolve(root, "host/desktop/node_modules/esbuild/lib/main.js")
    const sharedCompiler = existsSync(packagedCompiler) ? packagedCompiler : developmentCompiler
    const env = {
      ...process.env,
      ...(nodeDirectory ? { PATH: [nodeDirectory, process.env.PATH || ""].join(delimiter) }
        : { ELECTRON_RUN_AS_NODE: "1" }),
      ...(existsSync(sharedCompiler) ? { HH_EXTENSION_ESBUILD_MODULE: sharedCompiler } : {}),
    }
    await new Promise<void>((done, fail) => {
      // Fixed command and validated cwd: the extension cannot select an arbitrary
      // executable, working directory or shell argument through tool input.
      const child = spawn(executable, arguments_, {
        cwd: directory, windowsHide: true,
        shell: !explicitNpm && process.platform === "win32",
        env,
        stdio: ["ignore", "pipe", "pipe"],
      })
      let output = ""
      const capture = (chunk: Buffer) => { output = (output + String(chunk)).slice(-12000) }
      child.stdout.on("data", capture)
      child.stderr.on("data", capture)
      const timer = setTimeout(() => child.kill(), 300_000)
      child.once("error", cause => { clearTimeout(timer); fail(cause) })
      child.once("close", (code, signal) => {
        clearTimeout(timer)
        if (code === 0) done()
        else fail(error("extension_build", "Extension build failed", [{ extensionId, code, signal, output }]))
      })
    })
  }

  return { validateExtensionInstall, readGeneratedExtension, buildExtensionPackage }
}
