/** Strict, repeatable Windows scroll/paging gate.
 * Runs real React/Electron input and page receipts; never substitutes source
 * inspection or an arbitrary sleep for a completed UI transition.
 *
 * Usage from repo root: npm run verify:scroll-paging
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../..', import.meta.url))
const windows = process.platform === 'win32'
const npmCli = process.env.npm_execpath
  || resolve(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js')
const unitTests = [
  'plugins/chat-workspace/test/indexed-paging.test.ts',
  'plugins/chat-workspace/test/initial-history-bottom.test.ts',
  'plugins/chat-workspace/test/instant-wheel-scroll.test.ts',
  'plugins/chat-workspace/test/page-anchor.test.ts',
  'plugins/chat-workspace/test/scroll-follow-intent.test.ts',
  'plugins/chat-workspace/test/scroll-paging.test.ts',
  'plugins/chat-workspace/test/transcript-commit.test.ts',
  'plugins/chat-workspace/test/page-transaction.test.ts',
  'plugins/chat-workspace/test/page-wheel-gate.test.ts',
  'plugins/chat-workspace/test/paging-rpc-transaction.test.ts',
  'plugins/chat-workspace/cli/runtime/test/database-chat-caller-errors.test.ts',
]

const stages = [
  ['TypeScript: Chat UI SDK', 'npm', ['--prefix', 'package/chat-ui-react', 'run', 'typecheck']],
  ['TypeScript: Chat Workspace renderer', 'npm', ['--prefix', 'plugins/chat-workspace', 'run', 'typecheck']],
  ['TypeScript: Chat Workspace backend', 'npm', ['--prefix', 'plugins/chat-workspace', 'run', 'typecheck:backend']],
  ['TypeScript: CLI database paging', 'npm', ['--prefix', 'plugins/chat-workspace/cli/runtime', 'run', 'typecheck']],
  ['TypeScript: Desktop host', 'npm', ['--prefix', 'host/desktop', 'run', 'typecheck']],
  ['Unit: page contracts, DB errors, anchor, input', 'bun',
    ['test', '--preload', './plugins/chat-workspace/test/react-peers.ts', ...unitTests]],
  ['Build: Chat UI SDK and renderer', 'npm', ['--prefix', 'plugins/chat-workspace', 'run', 'build']],
  ['Build: Desktop host and backend', 'npm', ['--prefix', 'host/desktop', 'run', 'build:js']],
  ['Electron: startup, edge, nested pane, Send', process.execPath,
    ['plugins/chat-workspace/scripts/check-stream-scroll.mjs', '--opening-only']],
  ...[0, 300, 800].map(delay =>
    [`Electron: 4,000-row paging, simulated DB/HTTP delay ${delay} ms`, process.execPath,
      ['host/desktop/test/scroll-paging-gesture.browser.cjs'], { HH_PAGING_DELAY_MS: String(delay) }]),
]

let failed = false
for (const [label, command, args, extra = {}] of stages) {
  const env = { ...process.env, ...extra }
  // Electron must run as a browser, not as Node, even in a parent Node build.
  delete env.ELECTRON_RUN_AS_NODE
  console.log(`\n========== [PAGING GATE] ${label} ==========\n`)
  const started = Date.now()
  // Invoke npm's JS CLI through Node. Spawning an npm.cmd shell with args on
  // Windows emits DEP0190 and can misquote parameters on unusual install paths.
  const useNpmCli = command === 'npm' && existsSync(npmCli)
  const actualCommand = useNpmCli ? process.execPath : command
  const actualArgs = useNpmCli ? [npmCli, ...args] : args
  const result = spawnSync(actualCommand, actualArgs, {
    cwd: root, env, stdio: 'inherit', windowsHide: true,
    shell: windows && command === 'npm' && !useNpmCli, timeout: 120_000,
  })
  if (result.error || result.status !== 0) {
    console.error(`\n[PAGING GATE FAIL] ${label}: ${result.error?.message ?? `exit ${result.status}`}`)
    failed = true
    break
  }
  console.log(`[PAGING GATE PASS] ${label} (${((Date.now() - started) / 1000).toFixed(1)}s)`)
}
if (failed) process.exitCode = 1
else console.log('\n[PAGING GATE PASS] All stages passed. JavaScript Desktop assets are rebuilt. Native EXE on C: is not replaced.')
