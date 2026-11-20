import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRepositoryManager } from '../src/extension_state.ts'
import { openManagerPanel, closeManagerPanel } from '../src/extension_panel.ts'
import { managerError } from '../src/extension_error.ts'

async function fixture(run) {
  const root = await mkdtemp(join(tmpdir(), 'native-mcp-manager-'))
  try {
    const first = join(root, 'first'), second = join(root, 'second'); await mkdir(first); await mkdir(second)
    const stateFile = join(root, 'state.json'); let running = false, starts = 0, stops = 0, statusError
    const ports = { stateFile, initial: async () => ({ path: first }),
      status() { if (statusError) throw statusError; return { connected: running, nativeMcpRunning: running, installed: true } },
      async start(repo) { assert.equal(typeof repo.path, 'string'); running = true; starts++ },
      stop() { running = false; stops++ },
    }
    await run({ root, first, second, stateFile, ports, manager: createRepositoryManager(ports), count: () => ({ starts, stops }), failStatus: cause => { statusError = cause } })
  } finally { await rm(root, { recursive: true, force: true }) }
}
test('profiles persist; adding/removing only manages records and never changes repository data or permissions', () => fixture(async f => {
  const file = join(f.second, 'untouched.txt'); await writeFile(file, 'keep')
  const initial = await f.manager.command('status'); assert.equal(initial.repositories.length, 1); assert.deepEqual(f.count(), { starts: 0, stops: 0 })
  const added = await f.manager.command('add', { name: '<script>repo</script>', path: f.second })
  assert.equal(added.repositories.length, 2); assert.equal('permissions' in added.repositories[1], false)
  assert.equal((await createRepositoryManager(f.ports).command('status')).repositories[1].name, '<script>repo</script>')
  await f.manager.command('remove', { id: added.repositories[1].id })
  assert.equal(await readFile(file, 'utf8'), 'keep')
  assert.deepEqual(f.count(), { starts: 0, stops: 0 })
}))
test('rejects duplicate/missing/relative/root repos; failed commands do not poison the queue', () => fixture(async f => {
  await assert.rejects(f.manager.command('add', { name: 'Duplicate', path: f.first }), /already exists/)
  await assert.rejects(f.manager.command('add', { name: 'Missing', path: join(f.root, 'missing') }), /ENOENT/)
  await assert.rejects(f.manager.command('add', { name: 'Relative', path: '.' }), /absolute/)
  const { parse } = await import('node:path')
  await assert.rejects(f.manager.command('add', { name: 'Root', path: parse(f.root).root }), /non-root/)
  assert.equal((await f.manager.command('status')).repositories.length, 1)
}))
test('one explicit active repo, refuses live switch/removal, disable before switching, no permission endpoint', () => fixture(async f => {
  const added = await f.manager.command('add', { name: 'Second', path: f.second })
  const first = added.repositories[0], second = added.repositories[1]
  await f.manager.command('enable'); assert.equal(f.count().starts, 1)
  await assert.rejects(f.manager.command('select', { id: second.id }), /Tắt/)
  await assert.rejects(f.manager.command('remove', { id: first.id }), /Tắt/)
  await assert.rejects(f.manager.command('enable'), /đang chạy/)
  await assert.rejects(f.manager.command('permissions', { id: first.id, permissions: { mode: 'workspace_rw_auto' } }), /Unsupported/)
  await assert.rejects(f.manager.command('add', { name: 'Ignored policy', path: f.root, permissions: {} }), /Unsupported/)
  await f.manager.command('disable'); await f.manager.command('select', { id: second.id }); await f.manager.command('enable')
  assert.deepEqual(f.count(), { starts: 2, stops: 1 })
}))
test('status failures and corrupt persisted state fail closed rather than replacing state or starting', () => fixture(async f => {
  const cause = new Error('status unavailable'); f.failStatus(cause)
  await assert.rejects(f.manager.command('enable'), error => error === cause)
  assert.equal(f.count().starts, 0); f.failStatus(undefined)
  await writeFile(f.stateFile, '{broken')
  await assert.rejects(createRepositoryManager(f.ports).command('status'), SyntaxError)
  assert.equal(await readFile(f.stateFile, 'utf8'), '{broken')
}))
test('failed persistence leaves the previously committed state intact', () => fixture(async f => {
  const first = await f.manager.command('status')
  await mkdir(f.stateFile) // rename cannot replace a directory
  await assert.rejects(f.manager.command('add', { name: 'Second', path: f.second }))
  assert.deepEqual((await f.manager.command('status')).repositories, first.repositories)
}))
test('panel uses unguessable routes, exact Origin, method/content/body checks and rejects permission changes', async () => {
  let calls = 0
  const panel = await openManagerPanel('http://127.0.0.1:3210', { assets: new URL('../dist/', import.meta.url), error: managerError,
    command: async () => { calls++; return { activeId: null, repositories: [], runtime: { connected: false } } } })
  const post = (body, origin = 'http://127.0.0.1:3210') => fetch(new URL('command', panel.url), { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  try {
    assert.equal((await fetch(new URL('/command', panel.url))).status, 404)
    assert.equal((await post({ action: 'enable' }, 'https://attacker.invalid')).status, 403)
    assert.equal((await post({ action: 'enable' }, '')).status, 403)
    assert.equal((await post({ action: 'permissions' })).status, 400)
    assert.equal(calls, 0)
    const response = await post({ action: 'status' }); assert.equal(response.status, 200); assert.equal(calls, 1)
    assert.equal(response.headers.get('access-control-allow-origin'), 'http://127.0.0.1:3210')
    const oversized = await post({ action: 'add', input: { path: 'a'.repeat(40000) } }); assert.equal(oversized.status, 400)
    const error = (await oversized.json()).error; assert.equal(error.source, 'native_mcp_extension'); assert.deepEqual(error.causes, [])
  } finally { await closeManagerPanel(panel) }
})
test('HHError identity is retained and OS diagnostics survive normalization', () => {
  const original = { source: 'native', operation: 'spawn', type: 'os_error', message: 'failure', data: [{ code: 5 }], causes: [] }
  assert.equal(managerError('enable', original), original)
  const wrapped = managerError('read', Object.assign(new Error('missing'), { code: 'ENOENT', syscall: 'open', path: 'repo.json' }))
  assert.deepEqual(wrapped.data, [{ code: 'ENOENT', syscall: 'open', path: 'repo.json' }])
})

test('built plugin opens/closes independent panel instances without starting a tunnel', async () => {
  const { plugin } = await import('../dist/plugin.mjs')
  assert.deepEqual(await plugin.invoke({ api: 2 }), { pluginId: 'native-mcp', entry: 'panel.html' })
  const invalid = await plugin.invoke({ api: 3, input: { instanceId: 'bad', rendererOrigin: 'https://attacker.invalid' } })
  assert.equal(invalid.error.source, 'native_mcp_extension')
  const opened = await plugin.invoke({ api: 3, input: { instanceId: 'test-panel', rendererOrigin: 'http://127.0.0.1:3210' } })
  assert.equal(opened.ready, true)
  try {
    const asset = await fetch(new URL('embedded.js', opened.url)); assert.equal(asset.status, 200)
    assert.match(await asset.text(), /native-mcp.manager/)
    const duplicate = await plugin.invoke({ api: 3, input: { instanceId: 'test-panel', rendererOrigin: 'http://127.0.0.1:3210' } })
    assert.ok(duplicate.error)
  } finally { assert.deepEqual(await plugin.invoke({ api: 4, input: { instanceId: 'test-panel' } }), { closed: true }) }
  assert.deepEqual(await plugin.invoke({ api: 4, input: { instanceId: 'test-panel' } }), { closed: true })
})
