import { build } from "esbuild"
import { mkdir, writeFile } from "node:fs/promises"
import { readFileSync, existsSync } from "node:fs"
import { resolve } from "node:path"
import { createRequire } from "node:module"
const desktop = resolve(import.meta.dirname, "..")
const root = resolve(desktop, "../..")
const sdk = resolve(root, "package/chat-ui-react")
const require = createRequire(resolve(sdk, "package.json"))
const packages = { "@hh/chat-ui-react": sdk, "@hh/desktop-protocol": resolve(root, "package/desktop_protocol"), "@hh/error-contract": resolve(root, "package/error_contract") }
const resolvePublic = { name: "desktop-application-public-sdk", setup(build) {
  build.onResolve({ filter: /^@hh\/(chat-ui-react|desktop-protocol|error-contract)(\/.*)?$/ }, args => {
    const key = Object.keys(packages).find(name => args.path === name || args.path.startsWith(name + "/"))
    const manifest = JSON.parse(readFileSync(resolve(packages[key], "package.json"), "utf8"))
    const entry = manifest.exports[args.path === key ? "." : "." + args.path.slice(key.length)]
    const target = typeof entry === "string" ? entry : entry?.import ?? entry?.default
    if (!target || !existsSync(resolve(packages[key], target))) throw Error("Missing public SDK export: " + args.path)
    return { path: resolve(packages[key], target) }
  })
  build.onResolve({ filter: /^(react|react-dom)(\/.*)?$/ }, args => ({ path: require.resolve(args.path) }))
}}
const output = resolve(desktop, "dist/applications")
await mkdir(output, { recursive: true })
for (const tab of ["home","mcp","personalization"]) {
  const result = await build({ metafile:true, entryPoints: [resolve(root,"host/renderer/applications",tab+".public.tsx")], bundle:true, platform:"browser", format:"iife", target:"chrome130", outdir:output, entryNames:tab,
    assetNames:"assets/[name]-[hash]", loader:{".svg":"file",".png":"file",".woff":"file",".woff2":"file",".ttf":"file"}, plugins:[resolvePublic], define:{"process.env.NODE_ENV":JSON.stringify("production")} })
  for (const path of Object.keys(result.metafile.inputs)) if (/(^|[\\/])(?:workspace-frontend|plugins[\\/]chat-workspace)([\\/]|$)/.test(path)) throw Error("Application renderer crossed the Workspace Frontend boundary: " + path);
  await writeFile(resolve(output,tab+".html"), '<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'self\'; style-src \'self\' \'unsafe-inline\'; img-src \'self\' data: blob:; font-src \'self\' data:; object-src \'none\'; frame-src \'none\'; base-uri \'none\'"><meta name="viewport" content="width=device-width, initial-scale=1"><title>'+tab+'</title><link rel="stylesheet" href="./'+tab+'.css"></head><body><div id="root"></div><script src="./'+tab+'.js"></script></body></html>')
}
console.log("Independent Desktop application renderers:",output)
