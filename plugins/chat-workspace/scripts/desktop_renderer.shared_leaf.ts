import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import type * as Esbuild from "esbuild"

/** @shared-leaf-reason: Desktop and production-web preview must publish the
 * identical browser artifacts with the same staging and atomic-entry protocol.
 * The two executable owners supply their explicit compiler and React resolver;
 * this is the single actual renderer build and publication implementation.
 * @shared-leaf-alternatives: Importing another executable's .mjs entry from
 * preview couples two independent build lifecycles and hides the source graph.
 */
export async function buildDesktopRenderer({ build, transform, browserReactPeers }: {
  build: typeof Esbuild.build
  transform: typeof Esbuild.transform
  browserReactPeers: Esbuild.Plugin
}): Promise<void> {
  const assetLoader = { ".svg": "file", ".png": "file",
    ".woff": "file", ".woff2": "file", ".ttf": "file" } as const
  const root = resolve(import.meta.dirname, "..")
  const outdir = resolve(root, "dist/desktop")
  const frontendOutdir = resolve(root, "../../workspace-frontend/dist")
  const ui = resolve(root, "../../workspace-frontend/src/ui")
  await mkdir(resolve(root, "dist"), { recursive: true })

  const stage = await mkdtemp(resolve(root, "dist/.desktop-stage-"))
  await mkdir(resolve(stage, "chunks"), { recursive: true })
  const pluginSource = await readFile(resolve(root, "src/plugin.public.ts"), "utf8")
  const descriptor = await transform(pluginSource, { loader: "ts", format: "esm", target: "node24" })
  await writeFile(resolve(root, "dist/plugin.mjs"), descriptor.code)
  const skeleton = JSON.stringify(await readFile(
    resolve(root, "../../package/chat-ui-react/dist/desktop-skeleton.html"), "utf8"))

  try {
    await build({
      entryPoints: { embedded: resolve(ui, "embedded.public.ts"),
        "surface.boot": resolve(ui, "surface.boot.ts") }, outdir: stage,
      bundle: true, platform: "browser", format: "iife", target: "chrome130",
      minify: false, plugins: [browserReactPeers], entryNames: "[name]",
      assetNames: "assets/[name]-[hash]", loader: assetLoader,
      define: { __CHAT_WORKSPACE_BOOT__: skeleton },
    })
    const result = await build({
      entryPoints: [resolve(ui, "runtime.public.tsx")], outdir: stage,
      bundle: true, platform: "browser", format: "esm", target: "chrome130",
      splitting: true, minify: false, plugins: [browserReactPeers], metafile: true,
      entryNames: "[name]", chunkNames: "chunks/[name]-[hash]",
      assetNames: "assets/[name]-[hash]", loader: assetLoader,
      define: {
        "process.env.NODE_ENV": JSON.stringify("production"),
        __CHAT_WORKSPACE_BOOT__: skeleton,
      },
    })
    const outputs = result.metafile.outputs
    const runtime = Object.entries(outputs).find(([path, info]) =>
      path.endsWith("runtime.public.js") && !!info.entryPoint)
    const styles = Object.keys(outputs).filter(path => path.endsWith(".css"))
    if (!runtime || !styles.some(path => path.endsWith("runtime.public.css")))
      throw Error("Desktop UI build is missing its JavaScript or stylesheet")

    let html = await readFile(resolve(ui, "index.html"), "utf8")
    html = html.replace('<script type="module" src="./app.js"></script>', "")
      .replace('<link rel="stylesheet" href="./app.css"/>', "")
      .replace('<div id="desktop-startup" class="desktop-startup" role="status" aria-label="Đang khởi động Homegrowth Harness"><!--desktop-skeleton--></div>', "")
    await writeFile(resolve(stage, "index.html"), html)
    await copyFile(resolve(ui, "homegrowth_harness.svg"), resolve(stage, "homegrowth_harness.svg"))

    // Publish chunks before atomically replacing public entry files. Existing
    // windows can continue loading their former content-addressed chunks.
    const entries = await readdir(stage, { withFileTypes: true })
    for (const destination of [frontendOutdir, outdir]) {
      await mkdir(destination, { recursive: true })
      for (const entry of entries)
        if (entry.isDirectory()) await cp(resolve(stage, entry.name), resolve(destination, entry.name),
          { recursive: true, force: true })
      const publish = async (name: string) => {
        const temporary = resolve(destination, `.${name}.${process.pid}.pending`)
        try {
          await copyFile(resolve(stage, name), temporary)
          await rename(temporary, resolve(destination, name))
        } finally { await rm(temporary, { force: true }) }
      }
      for (const entry of entries)
        if (entry.isFile() && entry.name !== "index.html") await publish(entry.name)
      await publish("index.html")
    }
    console.log("Workspace Frontend runtime:", frontendOutdir)
    console.log("Legacy Desktop UI publication:", outdir)
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}
