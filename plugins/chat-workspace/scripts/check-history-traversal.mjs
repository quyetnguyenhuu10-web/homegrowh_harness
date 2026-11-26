import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { browserReactPeers } from './react-peers.ts'
const root = fileURLToPath(new URL('../../..', import.meta.url))
const require = createRequire(resolve(root, 'host/desktop/package.json'))
await mkdir(resolve(root, '.verify-audit'), { recursive: true })
const audit = await mkdtemp(resolve(root, '.verify-audit/history-traversal-'))
await require('esbuild').build({
  entryPoints: [resolve(root, 'tests/desktop-renderer/test/stream_scroll/history_traversal.tsx')],
  outdir: audit, entryNames: 'fixture', bundle: true, platform: 'browser', format: 'esm', target: 'chrome130',
  plugins: [browserReactPeers], loader: { '.woff': 'file', '.woff2': 'file', '.ttf': 'file', '.svg': 'file', '.png': 'file' },
  define: { 'process.env.NODE_ENV': '"production"' },
})
await writeFile(resolve(audit, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="fixture.css"><style>html,body,#root{height:100%;margin:0}#root{display:flex;flex-direction:column}</style></head><body><div id="root"></div><script type="module" src="fixture.js"></script></body></html>')
const env = { ...process.env, HH_SCROLL_HISTORY_AUDIT: audit }
delete env.ELECTRON_RUN_AS_NODE
const browser = process.argv.includes('--scrollbar') ? 'history_scrollbar.browser.cjs' : 'history_traversal.browser.cjs'
const child = spawn(require('electron'), ['--no-sandbox', resolve(root, 'tests/desktop-renderer/test/stream_scroll', browser)], {
  cwd: root, env, windowsHide: true, stdio: 'inherit',
})
const timer = setTimeout(() => { console.error('History traversal timed out'); child.kill() }, 360000)
try {
  process.exitCode = await new Promise((done, reject) => { child.once('error', reject); child.once('exit', code => done(code ?? 1)) })
} finally { clearTimeout(timer); console.log(JSON.stringify({ artifacts: audit })) }
