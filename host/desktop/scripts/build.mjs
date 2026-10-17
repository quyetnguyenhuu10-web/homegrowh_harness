import { build } from "esbuild"
import { mkdir } from "node:fs/promises"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
const root = fileURLToPath(new URL("..", import.meta.url))
// Build the service's declared entry before starting it; Host never imports it.
const servicePlugin = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", ["run", "build"], {
  cwd: `${root}/../../plugins/session-api-v2`, stdio: "inherit", shell: process.platform === "win32",
})
if (servicePlugin.error) throw servicePlugin.error
if (servicePlugin.status !== 0) process.exit(servicePlugin.status ?? 1)
for (const owner of ["lib/parse_token", "lib/tool_status", "lib/conversation_list", "package/session", "package/event_dispatcher"]) {
  const result = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", ["run", "build"], {
    cwd: `${root}/${owner}`, stdio: "inherit", shell: process.platform === "win32",
  })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}
await mkdir(`${root}/dist`, { recursive: true })
await build({ entryPoints: [`${root}/src/main.ts`, `${root}/src/preload.ts`],
  bundle: true, platform: "node", format: "cjs", outdir: `${root}/dist`,
  outExtension: { ".js": ".cjs" }, external: ["electron"], sourcemap: true })
const renderer = spawnSync("bun", ["scripts/build-desktop.ts"], {
  cwd: `${root}/../../plugins/ui`, stdio: "inherit", windowsHide: true,
})
if (renderer.error) throw renderer.error
if (renderer.status !== 0) process.exit(renderer.status ?? 1)
