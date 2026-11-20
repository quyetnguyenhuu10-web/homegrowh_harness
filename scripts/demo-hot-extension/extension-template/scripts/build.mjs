import { mkdir, copyFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
// Host supplies its packaged compiler when deploying an extension. A local
// development install may provide the same esbuild API as a dependency.
const { build } = createRequire(import.meta.url)(process.env.HH_EXTENSION_ESBUILD_MODULE || "esbuild");
await mkdir(new URL("dist/", root), { recursive: true });
await build({ entryPoints: [fileURLToPath(new URL("src/plugin.public.mts", root))],
  outfile: fileURLToPath(new URL("dist/plugin.mjs", root)),
  bundle: true, platform: "node", format: "esm", target: "node20" });
await build({ entryPoints: [fileURLToPath(new URL("src/panel/embedded.ts", root))],
  outfile: fileURLToPath(new URL("dist/embedded.js", root)),
  bundle: true, platform: "browser", format: "iife", target: "es2022" });
for (const name of ["panel.html", "embedded.css"])
  await copyFile(new URL("src/panel/" + name, root), new URL("dist/" + name, root));
console.log("Built Agent Spark backend and panel from TypeScript source.");
