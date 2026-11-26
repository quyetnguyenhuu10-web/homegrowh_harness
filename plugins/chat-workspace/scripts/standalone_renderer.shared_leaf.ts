import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises"
import { basename, resolve } from "node:path"
import type * as Esbuild from "esbuild"

/** @shared-leaf-reason: Both standalone build entrypoints and the local preview
 * must execute the identical renderer build, with the same source SDK and
 * React peer policy. This is the canonical build operation, not a wrapper
 * around another script's process or generated output.
 * @shared-leaf-alternatives: Importing the executable build entry from dev
 * creates a leaf-to-leaf dependency and couples preview to module side effects.
 */
export async function buildStandaloneRenderer({ build, browserReactPeers }: {
  build: typeof Esbuild.build
  browserReactPeers: Esbuild.Plugin
}): Promise<void> {
  const assetLoader = { ".svg": "file", ".png": "file",
    ".woff": "file", ".woff2": "file", ".ttf": "file" } as const
  const root = resolve(import.meta.dirname, ".."), outdir = resolve(root, "dist")
  await mkdir(outdir, { recursive: true })
  const result = await build({
    entryPoints: [resolve(root, "../../tests/desktop-renderer/demo/main.tsx")], outdir,
    bundle: true, platform: "browser", format: "esm", target: "chrome130",
    splitting: false, minify: false, entryNames: "[name]",
    plugins: [browserReactPeers], metafile: true, assetNames: "assets/[name]-[hash]",
    loader: assetLoader,
  })
  const js = Object.entries(result.metafile.outputs).find(([name, info]) =>
    name.endsWith("main.js") && !!info.entryPoint)
  if (!js) throw Error("Standalone renderer JavaScript is missing")
  const css = Object.keys(result.metafile.outputs).find(name => name.endsWith("main.css"))
  let html = await readFile(resolve(root, "../../tests/desktop-renderer/demo/index.html"), "utf8")
  html = html.replace("./main.tsx", "./" + basename(js[0]))
  if (css) html = html.replace("</head>", `<link rel="stylesheet" href="./${basename(css)}"></head>`)
  await writeFile(resolve(outdir, "index.html"), html)
  await copyFile(resolve(root, "../../tests/desktop-renderer/demo/computer-observation.png"), resolve(outdir, "computer-observation.png"))
  await copyFile(resolve(root, "../../tests/desktop-renderer/demo/BouncingBall.svg"), resolve(outdir, "BouncingBall.svg"))
  console.log("Standalone renderer built:", outdir)
}
