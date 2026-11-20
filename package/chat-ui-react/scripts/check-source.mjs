import { readdirSync } from "node:fs"
import { resolve, relative } from "node:path"
import { fileURLToPath } from "node:url"

const source = fileURLToPath(new URL("../src", import.meta.url))
const forbidden = []
function scan(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const file = resolve(directory, entry.name)
    if (entry.isDirectory()) scan(file)
    else if (/\.(js|jsx|mjs|cjs)$/i.test(entry.name)) forbidden.push(relative(source, file))
  }
}
scan(source)
if (forbidden.length) throw Error(`Chat UI SDK source must be TypeScript: ${forbidden.join(", ")}`)
console.log("Chat UI React SDK source policy: TypeScript only")
