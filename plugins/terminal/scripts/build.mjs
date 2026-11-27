import { createRequire } from "node:module"
const { build } = createRequire(import.meta.url)(process.env.HH_EXTENSION_ESBUILD_MODULE ?? "esbuild")
import { mkdir, copyFile, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../", import.meta.url));
await mkdir(new URL("../dist/", import.meta.url), { recursive: true });
await build({ absWorkingDir: root, entryPoints: ["src/plugin.public.ts"], outfile: "dist/plugin.mjs", platform: "node", format: "esm", target: "node24", bundle: true, packages: "external",
  plugins: [{ name: "offline-runtime-dependencies", setup(builder) {
    builder.onResolve({ filter: /^node-pty$/ }, () => ({ path: "../third_party/node-pty/lib/index.js", external: true }));
    builder.onResolve({ filter: /^node-pty\/package\.json$/ }, () => ({ path: fileURLToPath(new URL("../third_party/node-pty/package.json", import.meta.url)) }));
  } }] });
await build({ absWorkingDir: root, entryPoints: ["src/panel/embedded.public.ts"], outfile: "dist/embedded.js", platform: "browser", format: "iife", target: "chrome130", bundle: true, minify: true,
  alias: { "@xterm/xterm": fileURLToPath(new URL("../third_party/xterm/lib/xterm.mjs", import.meta.url)), "@xterm/addon-fit": fileURLToPath(new URL("../third_party/addon-fit/lib/addon-fit.mjs", import.meta.url)) } });
const css = await Promise.all(["third_party/xterm/css/xterm.css", "src/panel/embedded.css"].map(path => readFile(new URL("../" + path, import.meta.url), "utf8")));
await writeFile(new URL("../dist/embedded.css", import.meta.url), css.join("\n"));
await copyFile(new URL("../src/panel/panel.html", import.meta.url), new URL("../dist/panel.html", import.meta.url));
console.log("Terminal built (offline vendored node-pty 1.1.0, xterm 6.0.0, fit 0.11.0; HTTP streaming).");

await (await import("node:fs/promises")).copyFile(new URL("../../standalone-http.mjs", import.meta.url), new URL("../dist/standalone-http.mjs", import.meta.url));

await (await import("node:fs/promises")).rm(new URL("../dist/direct-child.mjs",import.meta.url),{force:true});
