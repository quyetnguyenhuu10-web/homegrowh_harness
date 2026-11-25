import { readFile, readdir, stat, rm } from "node:fs/promises";
import { dirname, join, resolve, relative, isAbsolute, sep } from "node:path";

/** Development retains old content-addressed chunks for open renderers. A
 * fresh installation only needs the graph reachable from current entry files.
 * Never run this against source output: the caller must provide a release tree.
 */
export async function pruneBrowserChunks(root) {
  const base = resolve(import.meta.dirname, "../../build/release-dist");
  const offset = relative(base, resolve(root));
  if (!offset || offset === ".." || offset.startsWith(`..${sep}`) || isAbsolute(offset))
    throw new Error("Chunk pruning is restricted to build/release-dist");
  const inside = file => { const r = relative(root, file); return r && r !== ".." && !r.startsWith(`..${sep}`) && !isAbsolute(r); };
  const queue = (await readdir(root, { withFileTypes: true })).filter(e => e.isFile()).map(e => join(root, e.name));
  const reached = new Set(queue);
  for (let index = 0; index < queue.length; index++) {
    const file = queue[index];
    if (!/\.(?:js|mjs|cjs|css|html|json|svg)$/i.test(file)) continue;
    const text = await readFile(file, "utf8");
    const references = [...text.matchAll(/["'`](\.{1,2}\/[^"'`\s?#]+)(?:[?#][^"'`\s]*)?["'`]/g)].map(match => match[1]);
    if (/\.css$/i.test(file)) references.push(...[...text.matchAll(/url\(\s*(\.{1,2}\/[^\s)]+)\s*\)/g)].map(match => match[1]));
    for (const reference of references) {
      const next = resolve(dirname(file), reference);
      if (!inside(next) || reached.has(next)) continue;
      if (!(await stat(next).catch(error => { if (error.code === "ENOENT") return null; throw error; }))?.isFile()) continue;
      reached.add(next); queue.push(next);
    }
  }
  let removedFiles = 0, removedBytes = 0;
  async function prune(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) await prune(file);
      else if (entry.isFile() && !reached.has(file)) {
        removedBytes += (await stat(file)).size; await rm(file); removedFiles++;
      }
    }
  }
  await prune(join(root, "chunks"));
  return { reachedFiles: reached.size, removedFiles, removedBytes };
}
