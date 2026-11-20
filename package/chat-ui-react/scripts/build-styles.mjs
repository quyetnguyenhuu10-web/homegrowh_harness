import { spawnSync } from "node:child_process"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { createRequire } from "node:module"

const root = fileURLToPath(new URL("..", import.meta.url))
const require = createRequire(import.meta.url)
const cli = resolve(require.resolve("@tailwindcss/cli/package.json"), "../dist/index.mjs")
const result = spawnSync(process.execPath, [cli,
  "-i", resolve(root, "src/streamdown.tailwind.css"),
  "-o", resolve(root, "src/presentation/chat_container/streamdown.generated.css")], {
  cwd: root, stdio: "inherit", windowsHide: true,
})
if (result.error) throw result.error
if (result.status !== 0) throw Error(`Streamdown stylesheet build failed (exit ${result.status})`)
