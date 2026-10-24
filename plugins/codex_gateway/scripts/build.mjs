import { mkdir, readFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
const root = resolve(import.meta.dirname, "..");
const dist = resolve(root, "dist");
await mkdir(dist, { recursive: true });
const build = spawnSync("bun", ["build", "src/panel/embedded.ts",
  "--target=browser", "--format=iife", "--outfile=dist/embedded.js"],
  { cwd: root, windowsHide: true, stdio: "inherit" });
if (build.error) throw build.error;
if (build.status !== 0) process.exit(build.status ?? 1);
for (const file of ["embedded.css", "panel.html"])
  await writeFile(resolve(dist, file), await readFile(resolve(root, "src/panel", file)));
console.log("Codex Gateway setup panel:", dist);
