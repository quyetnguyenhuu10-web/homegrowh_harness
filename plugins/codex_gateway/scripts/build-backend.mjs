// Compile authored Node .mts modules into deployable dist/ artifacts.
// Keeping the generated .mjs graph out of src/ prevents competing source
// identities while preserving the runtime's relative import/worker layout.
import { stripTypeScriptTypes } from "node:module";
import { mkdir, readdir, readFile, writeFile, rm } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

const sourceRoot = resolve(import.meta.dirname, "../src");
const outputRoot = resolve(import.meta.dirname, "../dist");
const checkOnly = process.argv.length === 3 && process.argv[2] === "--check";
if (process.argv.length > (checkOnly ? 3 : 2))
  throw Error("Usage: node scripts/build-backend.mjs [--check]");

const authored = new Map();
let emitted = 0;
async function collect(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "backend") await collect(path);
    } else if (entry.isFile() && entry.name.endsWith(".mts")) {
      const dest = join(outputRoot, relative(sourceRoot, path).replace(/\.mts$/, ".mjs"));
      authored.set(dest, path);
      // The same Public source is also compiled as the established CLI path;
      // both outputs contain the real implementation, with no runtime proxy.
      if (entry.name === "plugin.public.mts" && relative(sourceRoot, path).replaceAll("\\", "/") === "backend/plugin.public.mts")
        authored.set(join(outputRoot, "setup-local-key.mjs"), path);
    } else if (entry.isFile() && entry.name.endsWith(".mjs")) {
      // A stale in-source compiled module can shadow authored TypeScript.
      if ((await readFile(path, "utf8")).startsWith("// Generated from "))
        throw Error("Generated Codex module must be outside src/: " + path);
    }
  }
}
await collect(sourceRoot);

// A deleted authored module must never leave runnable stale compiled code.
async function checkOrphans(directory) {
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "backend") await checkOrphans(path);
    } else if (entry.isFile() && entry.name.endsWith(".mjs")
        && !authored.has(path)
        && (await readFile(path, "utf8")).startsWith("// Generated from ")) {
      throw Error("Orphaned generated Codex module: " + path);
    }
  }
}
await checkOrphans(outputRoot);

for (const [dest, path] of authored) {
  const source = await readFile(path, "utf8");
  // Authored import/export references point to .mts. The compiled runtime
  // graph uses .mjs without rewriting any external JavaScript dependencies.
  let compiled = stripTypeScriptTypes(source, { mode: "transform", sourceUrl: path })
    .replace(/(\b(?:from|import)\s*["'][^"'\n]+)\.mts(?=["'])/g, "$1.mjs");
  if (dest === join(outputRoot, "setup-local-key.mjs")) {
    // The same Public implementation is also the deployed key CLI. Rebase its
    // direct imports from dist/backend/ to dist/, without a runtime proxy.
    compiled = compiled
      .replace(/(\b(?:from|import)\s*["'])\.\//g, "$1./backend/")
      .replace(/new URL\("\.\.\/\.\.\/dist\/"/g, 'new URL("./"');
  }
  const output = "// Generated from " + relative(sourceRoot, path).replaceAll("\\", "/")
    + ". Do not edit directly.\n" + compiled;
  let old;
  try { old = await readFile(dest, "utf8"); }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  if (checkOnly && old !== output)
    throw Error("Codex generated module differs from its .mts source: " + dest);
  if (!checkOnly && old !== output) {
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, output);
  }
  emitted++;
}
console.log("Codex Gateway Node backend:", emitted, checkOnly ? "modules verified" : "modules emitted");
if(!checkOnly){await mkdir(outputRoot,{recursive:true});await writeFile(join(outputRoot,"vendor-projection.mjs"),await readFile(resolve(sourceRoot,"../../vendor-projection.mjs")));await rm(join(outputRoot,"vendor-chat-http.mjs"),{force:true});}
