import { build } from "esbuild"
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises"
import { resolve } from "node:path"
import { spawnSync } from "node:child_process"

// Source remains TypeScript (.ts). Node executes this build script using its
// built-in TypeScript stripping; esbuild emits JavaScript into dist/ only.
const root: string = resolve(import.meta.dirname, "..")
const dist: string = resolve(root, "dist")
const astryxRoot: string = resolve(root, "../../package/vendor-tab-ui")
const astryx = spawnSync(process.execPath, ["scripts/build.mjs"], {
  cwd: astryxRoot, stdio: "inherit", windowsHide: true,
})
if (astryx.error) throw astryx.error
if (astryx.status !== 0) process.exit(astryx.status ?? 1)
await mkdir(dist, { recursive: true })
await build({
  entryPoints: [resolve(root, "src/index.ts")],
  outfile: resolve(dist, "index.js"),
  bundle: true, platform: "node", format: "esm", target: "node24",
  sourcemap: false, logLevel: "warning",
})
await build({
  entryPoints: [resolve(root, "src/ui/embedded.public.ts")],
  alias: {"@hh/vendor-tab-ui/canvas":resolve(astryxRoot,"src/conversation_canvas.public.ts")},
  outfile: resolve(dist, "embedded.js"),
  bundle: true, platform: "browser", format: "iife", target: "es2022",
  sourcemap: false, logLevel: "warning",
})
await Promise.all([
  copyFile(resolve(root, "src/ui/panel.html"), resolve(dist, "panel.html")),
])
// Use the REAL Meta Astryx TabList React island inside this vendor panel
// only, without introducing React into the Host tab compositor.
const [islandJS, islandCSS, vendorJS, vendorCSS] = await Promise.all([
  readFile(resolve(astryxRoot, "dist/vendor-tabs.js"), "utf8"),
  readFile(resolve(astryxRoot, "dist/vendor-tabs.css"), "utf8"),
  readFile(resolve(dist, "embedded.js"), "utf8"),
  readFile(resolve(root, "src/ui/embedded.css"), "utf8"),
])
await Promise.all([
  writeFile(resolve(dist, "embedded.js"), islandJS + "\n" + vendorJS),
  writeFile(resolve(dist, "embedded.css"), vendorCSS + "\n" + islandCSS),
])
console.log("Antigravity TypeScript build complete:", dist)

await (await import("node:fs/promises")).copyFile(new URL("../../standalone-http.mjs", import.meta.url), new URL("../dist/standalone-http.mjs", import.meta.url));
await copyFile(resolve(root,"../vendor-projection.mjs"),resolve(dist,"vendor-projection.mjs"))
await (await import("node:fs/promises")).rm(resolve(dist,"vendor-chat-http.mjs"),{force:true})

await (await import("node:fs/promises")).rm(new URL("../dist/direct-child.mjs",import.meta.url),{force:true});
