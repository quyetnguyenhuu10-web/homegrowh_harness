import { spawnSync } from "node:child_process"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("../../..", import.meta.url))
const audit = resolve(root, ".verify-audit")
await mkdir(audit, { recursive: true })
const temporary = await mkdtemp(resolve(audit, "terminal-layout-"))
const fixture = spawnSync("bun", ["build", resolve(root, "tests/desktop-renderer/test/terminal_layout/fixture.tsx"),
  "--target=browser", "--outdir", temporary], { stdio: "inherit", windowsHide: true })
if (fixture.error) throw fixture.error
if (fixture.status !== 0) throw Error("Terminal layout fixture build failed")
await writeFile(resolve(temporary, "index.html"), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="./fixture.css"><style>body{margin:0;background:#101010}#root{display:flex;width:100vw;height:100vh}</style></head><body><div id="root"></div><script type="module" src="./fixture.js"></script></body></html>')
const require = createRequire(resolve(root, "host/desktop/package.json"))
const env = { ...process.env, HH_TERMINAL_LAYOUT_AUDIT: temporary }
delete env.ELECTRON_RUN_AS_NODE
const child = spawnSync(require("electron"), [resolve(root, "tests/desktop-renderer/test/terminal_layout/browser.cjs")],
  { env, windowsHide: true, stdio: "inherit", timeout: 45000 })
if (child.error) throw child.error
if (child.status !== 0) throw Error(`Terminal layout browser regression failed: status=${child.status}, signal=${child.signal}, error=${child.error?.message ?? "none"}`)
