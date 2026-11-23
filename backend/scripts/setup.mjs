/** Root-only setup. Does not install, build, or launch Chat/Host packages.
 * Usage: node backend/scripts/setup.mjs [--start]
 */
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const repository = fileURLToPath(new URL("../..", import.meta.url))
const root = resolve(repository, "backend")
const errorContract = resolve(repository, "package/error_contract")
const start = process.argv.slice(2).join(" ") === "--start"
if (process.argv.length > 2 && !start)
  throw Error("Usage: node backend/scripts/setup.mjs [--start]")

function npmCli() {
  const candidates = [process.env.npm_execpath,
    resolve(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js")]
  const found = candidates.find(path => path && existsSync(path))
  if (!found) throw Error("Node.js with npm is required to set up Root")
  return found
}

async function run(executable, args) {
  await new Promise((resolve, reject) => {
    const process = spawn(executable, args, {
      cwd: repository, windowsHide: true, stdio: "inherit",
    })
    process.once("error", reject)
    process.once("exit", (code, signal) => code === 0 ? resolve()
      : reject(Error(`${args.join(" ")} failed (exit=${code}, signal=${signal})`)))
  })
}

const npm = npmCli()
// Error Contract's own authoring script requires TypeScript at its own
// package location. Installing only backend/node_modules cannot satisfy
// module resolution in a truly fresh checkout outside the parent repo.
await run(process.execPath, [npm, "install", "--prefix", errorContract,
  "--package-lock=false", "--ignore-scripts", "--include=dev", "--no-audit", "--no-fund"])
await run(process.execPath, [npm, "ci", "--prefix", root,
  "--ignore-scripts", "--include=dev", "--no-audit", "--no-fund"])
await run(process.execPath, [npm, "run", "build", "--prefix", errorContract])
await run(process.execPath, [npm, "run", "build", "--prefix", root])
if (start) await run(process.execPath, [resolve(root, "scripts/start.mjs")])
