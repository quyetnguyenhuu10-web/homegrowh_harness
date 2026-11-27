import { createRequire } from "node:module"
const { build } = createRequire(import.meta.url)(process.env.HH_EXTENSION_ESBUILD_MODULE ?? "esbuild")
import { mkdir, writeFile, copyFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { resolve } from "node:path"

const root = fileURLToPath(new URL("../", import.meta.url))
await mkdir(resolve(root, "dist"), { recursive: true })
await build({
  absWorkingDir: root, entryPoints: ["src/plugin.public.ts"],
  outfile: "dist/plugin.cjs", bundle: true, platform: "node",
  format: "cjs", target: "node24", packages: "bundle",
})
await build({
  absWorkingDir: root, entryPoints: ["src/panel/embedded.ts"],
  outfile: "dist/embedded.js", bundle: true, platform: "browser",
  format: "iife", target: "chrome130", minify: true,
})
await copyFile(resolve(root, "src/panel/embedded.css"), resolve(root, "dist/embedded.css"))
await writeFile(resolve(root,"dist/panel.html"),"<!doctype html>\n<html lang=\"vi\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Camera</title><link rel=\"stylesheet\" href=\"./embedded.css\"><script defer src=\"./embedded.js\"></script></head><body data-hh-direct id=\"hh-extension-view\"></body></html>\n")
console.log("Camera plugin built.")

await (await import("node:fs/promises")).copyFile(new URL("../../standalone-http.mjs", import.meta.url), new URL("../dist/standalone-http.mjs", import.meta.url));

await (await import("node:fs/promises")).rm(new URL("../dist/direct-child.mjs",import.meta.url),{force:true});
