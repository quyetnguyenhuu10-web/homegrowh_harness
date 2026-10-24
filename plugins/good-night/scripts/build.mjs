import { mkdir, copyFile } from "node:fs/promises";
const root = new URL("../", import.meta.url);
await mkdir(new URL("dist/", root), { recursive: true });
for (const asset of ["embedded.js", "embedded.css", "panel.html"])
  await copyFile(new URL(`src/panel/${asset}`, root), new URL(`dist/${asset}`, root));
console.log("Built good-night panel (no dependencies or network downloads).");
