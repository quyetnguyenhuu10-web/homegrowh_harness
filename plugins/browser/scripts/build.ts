import { mkdir, copyFile, readFile, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { resolve } from "node:path";
import { checkSource } from "./check-source.shared_leaf.ts";

const root = resolve(import.meta.dirname, "..");
const dist = resolve(root, "dist");
await checkSource(root);
await mkdir(dist, { recursive: true });
for (const [source, output] of [
  ["src/index.ts", "index.js"],
  ["src/plugin.public.ts", "plugin.public.js"],
  ["src/panel/embedded.ts", "embedded.js"],
]) {
  const input = resolve(root, source);
  const typescript = await readFile(input, "utf8");
  const javascript = stripTypeScriptTypes(typescript, { mode: "transform", sourceUrl: input });
  await writeFile(resolve(dist, output), javascript, "utf8");
}
await writeFile(resolve(dist, "embedded.css"),
  await readFile(resolve(root, "src/panel/embedded.css"), "utf8"));
await copyFile(resolve(root, "src/panel/panel.html"), resolve(dist, "panel.html"));

await (await import("node:fs/promises")).copyFile(new URL("../../standalone-http.mjs", import.meta.url), new URL("../dist/standalone-http.mjs", import.meta.url));

await (await import("node:fs/promises")).rm(new URL("../dist/direct-child.mjs",import.meta.url),{force:true});
