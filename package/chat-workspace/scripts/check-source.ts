import { readdir } from "node:fs/promises"
import { resolve, relative, extname } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const generated = new Set(["node_modules", "dist", "build", ".git"])
const javascript = new Set([".js", ".jsx", ".mjs", ".cjs"])

/** Scan every package-owned src tree, including independent internal/lib owners.
 * Tests/scripts and generated output may use JS; production source may not. */
export async function javascriptSources(root: string): Promise<string[]> {
  const found: string[] = []
  const walk = async (directory: string, source: boolean): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (!source && generated.has(entry.name)) continue
      const path = resolve(directory, entry.name)
      if (entry.isDirectory()) await walk(path, source || entry.name === "src")
      else if (javascript.has(extname(entry.name).toLowerCase()) && source)
        found.push(relative(root, path).replaceAll("\\", "/"))
    }
  }
  await walk(root, false)
  return found.sort()
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const root = fileURLToPath(new URL("..", import.meta.url))
  const files = await javascriptSources(root)
  if (files.length) {
    console.error("Chat Workspace source must be TypeScript; JavaScript is only allowed in build output/tests/scripts:\n"
      + files.map(file => `  ${file}`).join("\n"))
    process.exitCode = 1
  } else console.log("Chat Workspace source policy: TypeScript only")
}
