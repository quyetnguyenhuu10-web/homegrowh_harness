import { readdirSync, readFileSync } from "node:fs"
import { resolve, relative, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const source = fileURLToPath(new URL("../src", import.meta.url))
function scan(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = resolve(directory, entry.name)
    if (entry.isDirectory()) { scan(file); continue }
    if (!entry.name.endsWith(".ts")) throw Error(`SDK source must be TypeScript: ${relative(source, file)}`)
    const text = readFileSync(file, "utf8")
    for (const match of text.matchAll(/(?:from\s*|import\s*\(|import\s*)["']([^"']+)["']/g)) {
      if (!match[1].startsWith("node:") && (!match[1].startsWith(".") || relative(source, resolve(dirname(file), match[1])).startsWith("..")))
        throw Error(`SDK import escapes its source boundary: ${file}: ${match[1]}`)
    }
    if (/\b(?:window|document|localStorage)\s*\.|@hh\/|\b(?:setTimeout|setInterval|fetch)\s*\(/.test(text))
      throw Error(`SDK source contains a platform, application or scheduling dependency: ${file}`)
  }
}
scan(source)
console.log("native-file-lock SDK: TypeScript-only, closed source boundary")
