import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { mkdir, copyFile } from "node:fs/promises";
const require = createRequire(import.meta.url);
const { build } = require(process.env.HH_EXTENSION_ESBUILD_MODULE ?? "../../../host/desktop/node_modules/esbuild/lib/main.js");
const root = fileURLToPath(new URL("../", import.meta.url));
await mkdir(new URL("../dist/", import.meta.url), { recursive: true });
await build({ absWorkingDir: root, entryPoints: ["src/extension.public.ts"], outfile: "dist/plugin.mjs", platform: "node", format: "esm", target: "node24", bundle: true, packages: "external" });
await build({ absWorkingDir: root, entryPoints: ["src/panel/embedded.public.ts"], outfile: "dist/embedded.js", platform: "browser", format: "iife", target: "chrome130", bundle: true });
for (const name of ["embedded.css", "panel.html"]) await copyFile(new URL("../src/panel/" + name, import.meta.url), new URL("../dist/" + name, import.meta.url));
console.log("Native MCP extension built: isolated backend, retained panel, unchanged standalone server.");

await (await import("node:fs/promises")).copyFile(new URL("../../standalone-http.mjs", import.meta.url), new URL("../dist/standalone-http.mjs", import.meta.url));

await (await import("node:fs/promises")).rm(new URL("../dist/direct-child.mjs",import.meta.url),{force:true});
