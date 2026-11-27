import { mkdir, readFile, writeFile } from "node:fs/promises"
import { basename, resolve } from "node:path"
import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import { spawnSync } from "node:child_process"
import { build } from "esbuild"
import { resolveGitBinary } from "dugite"

const root = resolve(import.meta.dirname, "..")
// npm may block dependency postinstall scripts. A successful UI bundle is
// insufficient: Git View requires Dugite's own checksum-verified native Git.
// Provision only this pinned dependency, never enable all install scripts or
// fall back to system Git. Warm/offline builds do not download anything.
const require = createRequire(import.meta.url)
const dugite = resolve(require.resolve("dugite/package.json"), "..")
const gitBinary = resolveGitBinary(resolve(dugite, "git"))
if (!existsSync(gitBinary)) {
  const download = spawnSync(process.execPath, [resolve(dugite, "script/download-git.js")], {
    cwd: dugite, stdio: "inherit", windowsHide: true, timeout: 180_000,
  })
  if (download.error || download.status !== 0 || !existsSync(gitBinary))
    throw Error(`Cannot provision Dugite bundled Git: ${gitBinary}`, { cause: download.error })
}
const gitProbe = spawnSync(gitBinary, ["--version"], { encoding: "utf8", windowsHide: true, timeout: 15_000 })
if (gitProbe.error || gitProbe.status !== 0 || !gitProbe.stdout?.startsWith("git version "))
  throw Error(`Dugite bundled Git is not executable: ${gitBinary}`, { cause: gitProbe.error })
const outdir = resolve(root, "dist")
await mkdir(outdir, { recursive: true })
const packageJson: { main: string } = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"))
// The browser executable composes independently owned Public capabilities.
// The literal dynamic import stays in the real esbuild graph, so review/diff
// remains a lazy chunk rather than being bundled into first paint.
const panelEntry = (name: string) => ({
  contents: `import { startGitPanel } from "./panel/panel_view.public.tsx";
const loadChanges = () => import("./review.public.tsx").then(module => module.GitHubChanges);
void startGitPanel(loadChanges);
`,
  resolveDir: resolve(root, "src"),
  sourcefile: `${name}.tsx`,
  loader: "tsx" as const,
})

// @pierre/diffs relies on a side-effect import to register its custom element
// and adopt the bundled stylesheet inside Shadow DOM. Bun.build prunes that
// import, leaving a visible but entirely unstyled diff. esbuild preserves the
// package-declared side effect and bundles its local CSS without network access.
const renderer = await build({
  entryPoints: { main: resolve(root, "demo/main.tsx") },
  outdir,
  bundle: true,
  platform: "browser",
  format: "esm",
  target: "chrome130",
  metafile: true,
  entryNames: "[name]",
})
const panelRenderer = await build({
  stdin: panelEntry("panel"),
  outdir,
  bundle: true,
  platform: "browser",
  format: "esm",
  target: "chrome130",
  metafile: true,
  entryNames: "panel",
})
// One tiny synchronous adapter paints the shell. The heavy React/Pierre code
// is loaded after the browser has painted the skeleton (Git owns both assets).
const embeddedBoot = await build({
  entryPoints: [resolve(root, "src/panel/embedded.public.ts")],
  outdir, entryNames: "embedded", bundle: true, platform: "browser",
  format: "iife", target: "chrome130", metafile: true, minify: true,
})
if (!Object.keys(embeddedBoot.metafile.outputs).some(path => path.endsWith("embedded.css")))
  throw Error("Lightweight Git skeleton stylesheet was not built")
const embeddedRuntime = await build({
  stdin: panelEntry("embedded.runtime"),
  outdir, entryNames: "embedded.runtime", bundle: true, platform: "browser",
  format: "esm", splitting: true, chunkNames: "git-chunks/[name]-[hash]",
  target: "chrome130", metafile: true, minify: true,
  alias: {
    react: resolve(root, "node_modules/react"),
    "react-dom": resolve(root, "node_modules/react-dom"),
  },
})
if (!Object.keys(embeddedRuntime.metafile.outputs).some(path => path.endsWith("embedded.runtime.css")))
  throw Error("Git full runtime stylesheet was not built")
const bootstrapFile = resolve(outdir, "embedded.js")
const bootstrapSize = (await readFile(bootstrapFile)).byteLength
if (bootstrapSize > 12 * 1024)
  throw Error("Git first-paint adapter grew into the heavy UI bundle: " + bootstrapSize)
const skeletonSize = (await readFile(resolve(outdir, "embedded.css"))).byteLength
if (skeletonSize > 4 * 1024)
  throw Error("Git first-paint skeleton CSS is too large: " + skeletonSize)
const runtimeSize = (await readFile(resolve(outdir, "embedded.runtime.js"))).byteLength
if (runtimeSize > 512 * 1024)
  throw Error("Git startup runtime now contains heavy diff modules: " + runtimeSize)
if (!Object.keys(embeddedRuntime.metafile.outputs).some(path =>
  path.includes("git-chunks/") && path.endsWith(".js")))
  throw Error("Git detail/diff modules must be code-split and lazily loaded")
const js = Object.keys(renderer.metafile.outputs).find(output =>
  output.endsWith(".js") && renderer.metafile.outputs[output]?.entryPoint?.endsWith("demo/main.tsx")
)
if (!js) throw new Error("GitHub renderer output is missing")
// Do not ship a renderer that displays Pierre's raw, unstyled Shadow DOM.
const rendererSource = await readFile(js, "utf8")
if (!rendererSource.includes("adoptedStyleSheets") ||
    !rendererSource.includes("--diffs-font-fallback")) {
  throw new Error("GitHub renderer is missing the bundled @pierre/diffs Shadow DOM stylesheet")
}
const css = Object.keys(renderer.metafile.outputs).find(output => output.endsWith("main.css"))
let html = await readFile(resolve(root, "demo/index.html"), "utf8")
html = html.replace("./main.tsx", `./${basename(js)}`)
if (css) html = html.replace("</head>", `  <link rel="stylesheet" href="./${basename(css)}">\n</head>`)
await writeFile(resolve(outdir, "index.html"), html)
let panelHtml = await readFile(resolve(root, "demo/index.html"), "utf8")
panelHtml = panelHtml.replace("./main.tsx", "./panel.js").replace("GitHub · UI demo", "GitHub · Panel")
if (css) {
  // Each renderer receives its own stylesheet; shared CSS is already bundled
  // by esbuild's entry-specific dependency graph.
  const panelCss = Object.keys(panelRenderer.metafile.outputs).find(output =>
    output.endsWith("panel.css")) ?? css
  panelHtml = panelHtml.replace("</head>", `  <link rel="stylesheet" href="./${basename(panelCss)}">\n</head>`)
}
await writeFile(resolve(outdir, "panel.html"), panelHtml)

await build({
  entryPoints: { plugin: resolve(root, "src/panel/plugin.public.ts") },
  outdir, bundle: true, platform: "node", format: "cjs",
  outExtension: { ".js": ".cjs" }, external: ["dugite"],
})

const electronBuild = await build({
  entryPoints: [resolve(root, "demo/electron.ts"), resolve(root, "demo/preload.ts")],
  outdir,
  bundle: true,
  platform: "node",
  format: "cjs",
  outExtension: { ".js": ".cjs" },
  // Dugite locates its bundled Git relative to its installed package.
  external: ["electron", "dugite"],
  metafile: true,
})
const mainEntry = resolve(root, packageJson.main)
if (!Object.keys(electronBuild.metafile.outputs).some(output =>
  resolve(output) === mainEntry && electronBuild.metafile.outputs[output]?.entryPoint?.endsWith("demo/electron.ts")
)) {
  throw new Error(`Electron entrypoint ${packageJson.main} does not match the built main process`)
}
console.log("GitHub demo built:", outdir)

await (await import("node:fs/promises")).copyFile(new URL("../../standalone-http.mjs", import.meta.url), new URL("../dist/standalone-http.mjs", import.meta.url));

await writeFile(resolve(outdir,"panel.html"),"<!doctype html>\n<html lang=\"vi\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>GitHub</title><link rel=\"stylesheet\" href=\"./embedded.css\"><script defer src=\"./embedded.js\"></script></head><body data-hh-direct id=\"hh-extension-view\"></body></html>\n");

await (await import("node:fs/promises")).rm(new URL("../dist/direct-child.mjs",import.meta.url),{force:true});
