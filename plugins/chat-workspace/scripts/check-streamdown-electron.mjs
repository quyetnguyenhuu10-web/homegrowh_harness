import { spawn, spawnSync } from "node:child_process"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../../..", import.meta.url))
const auditRoot = resolve(root, ".verify-audit")
await mkdir(auditRoot, { recursive: true })
const directory = await mkdtemp(resolve(auditRoot, "streamdown-electron-"))
const result = spawnSync("bun", ["build", resolve(root, "plugins/chat-workspace/test/streamdown_electron/fixture.tsx"),
  "--target=browser", "--production", "--outdir", directory], { stdio: "inherit", windowsHide: true })
if (result.error) throw result.error
if (result.status !== 0) throw Error(`Streamdown fixture build failed: exit ${result.status}`)
await writeFile(resolve(directory, "index.html"), `<!doctype html><html><head><meta charset="utf-8">
  <link rel="stylesheet" href="./fixture.css"><style>
  html,body{height:100%;width:100%;margin:0;overflow:hidden}
  .desktop-titlebar{position:absolute;top:0;left:0;right:0;height:32px;background:#181818}
  #root{position:absolute;inset:32px 0 0;display:flex;min-height:0}
  </style></head><body><div class="desktop-titlebar"></div><div id="root"></div><script type="module" src="./fixture.js"></script></body></html>`)

const require = createRequire(resolve(root, "host/desktop/package.json"))
const env = { ...process.env, HH_STREAMDOWN_AUDIT: directory }
delete env.ELECTRON_RUN_AS_NODE
const browser = process.argv.includes("--flowtoken-only") ? "browser_flowtoken.cjs" : "browser.cjs"
const electron = spawn(require("electron"), [resolve(root, "plugins/chat-workspace/test/streamdown_electron", browser)],
  { env, windowsHide: true, stdio: "inherit" })
const timeout = setTimeout(() => { console.error("Streamdown Electron smoke test timed out"); electron.kill() }, 60000)
try {
  const code = await new Promise((done, reject) => {
    electron.once("error", reject)
    electron.once("exit", done)
  })
  process.exitCode = code ?? 1
  console.log(JSON.stringify({ artifacts: directory }))
} finally { clearTimeout(timeout) }
