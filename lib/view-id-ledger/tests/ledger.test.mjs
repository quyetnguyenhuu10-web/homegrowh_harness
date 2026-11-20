import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { openViewIdLedger, ViewIdLedgerFault } from '../dist/ledger.public.js'

const owner = (changes = {}) => ({
  backendId: 'backend-1', conversationId: 'conversation-1', viewId: 'view-1',
  userId: 'user-1', clientId: 'phone-1', ...changes,
})
const key = ({ backendId, viewId }) => ({ backendId, viewId })

function reject(call, type) {
  assert.throws(call, failure => {
    assert.ok(failure instanceof ViewIdLedgerFault, String(failure))
    assert.equal(failure.type, type)
    assert.equal(failure.source, 'view_id_ledger')
    assert.ok(Array.isArray(failure.data))
    assert.ok(Array.isArray(failure.causes))
    return true
  })
}

function fixture(run) {
  const folder = mkdtempSync(join(tmpdir(), 'hh-view-ledger-'))
  try { return run(join(folder, 'views.sqlite')) }
  finally { rmSync(folder, { recursive: true, force: true }) }
}

test('one immutable owner; duplicate claim never implies Native open', () => fixture(path => {
  const db = openViewIdLedger(path)
  try {
    const claim = db.claim(owner())
    assert.deepEqual(claim, { status: 'claimed', ...owner(), lifecycle: 'claimed' })
    assert.deepEqual(db.claim(owner()), { ...claim, status: 'existing' })
    assert.deepEqual(db.lookup(key(owner())), { ...owner(), lifecycle: 'claimed' })
    assert.equal(db.lookup(key(owner({ viewId: 'missing' }))), null)
    assert.deepEqual(Object.keys(db).sort(), [
      'beginPage', 'claim', 'close', 'finishPage', 'lookup', 'markOpened', 'markReleased',
    ])
  } finally { db.close() }
}))

test('same View ID cannot rebind conversation, user or client', () => fixture(path => {
  const db = openViewIdLedger(path)
  try {
    db.claim(owner())
    for (const changed of [
      { conversationId: 'other-conversation' }, { userId: 'other-user' },
      { clientId: 'other-phone' },
    ]) reject(() => db.claim(owner(changed)), 'duplicate_identity')
    assert.deepEqual(db.lookup(key(owner())), { ...owner(), lifecycle: 'claimed' })
    assert.equal(db.claim(owner({ backendId: 'backend-2' })).status, 'claimed')
    assert.equal(db.claim(owner({ viewId: 'view-2' })).status, 'claimed')
    assert.equal(db.claim(owner({ viewId: 'view-3', conversationId: 'other-conversation' })).status, 'claimed')
  } finally { db.close() }
}))

test('markOpened requires exact owner and known claim; no synthetic opening', () => fixture(path => {
  const db = openViewIdLedger(path)
  try {
    reject(() => db.markOpened(owner()), 'missing_claim')
    reject(() => db.markReleased(owner()), 'missing_claim')
    db.claim(owner())
    for (const changed of [
      { userId: 'other-user' }, { clientId: 'other-phone' },
      { conversationId: 'other-conversation' },
    ]) {
      reject(() => db.markOpened(owner(changed)), 'owner_mismatch')
      reject(() => db.markReleased(owner(changed)), 'owner_mismatch')
    }
    assert.deepEqual(db.lookup(key(owner())), { ...owner(), lifecycle: 'claimed' })
    const opened = db.markOpened(owner())
    assert.deepEqual(opened, { status: 'opened', ...owner(), lifecycle: 'opened' })
    assert.deepEqual(db.markOpened(owner()), { ...opened, status: 'existing' })
    assert.equal(db.claim(owner()).lifecycle, 'opened')
  } finally { db.close() }
}))

test('release is terminal, duplicate release idempotent, and never returns to opened', () => fixture(path => {
  const db = openViewIdLedger(path)
  try {
    db.claim(owner())
    db.markOpened(owner())
    const released = db.markReleased(owner())
    assert.deepEqual(released, { status: 'released', ...owner(), lifecycle: 'released' })
    assert.deepEqual(db.markReleased(owner()), { ...released, status: 'existing' })
    assert.equal(db.claim(owner()).status, 'existing')
    assert.equal(db.claim(owner()).lifecycle, 'released')
    reject(() => db.markOpened(owner()), 'lifecycle_conflict')
    reject(() => db.claim(owner({ userId: 'new-user' })), 'duplicate_identity')
    assert.equal(db.lookup(key(owner())).lifecycle, 'released')
  } finally { db.close() }
}))

test('claimed can be released without asserting the unknown Native open ever succeeded', () => fixture(path => {
  const db = openViewIdLedger(path)
  try {
    db.claim(owner())
    assert.deepEqual(db.markReleased(owner()), { status: 'released', ...owner(), lifecycle: 'released' })
    reject(() => db.markOpened(owner()), 'lifecycle_conflict')
    assert.equal(db.markReleased(owner()).status, 'existing')
  } finally { db.close() }
}))

test('orphan claim survives close/reopen; operations after close fail', () => fixture(path => {
  const first = openViewIdLedger(path)
  first.claim(owner())
  first.close()
  first.close()
  reject(() => first.claim(owner()), 'closed')
  reject(() => first.lookup(key(owner())), 'closed')
  reject(() => first.markOpened(owner()), 'closed')
  reject(() => first.beginPage({ ...owner(), requestId: 1, direction: 'older' }), 'closed')
  reject(() => first.finishPage({ ...owner(), requestId: 1, direction: 'older' }), 'closed')
  reject(() => first.markReleased(owner()), 'closed')
  const reopened = openViewIdLedger(path)
  try {
    assert.deepEqual(reopened.claim(owner()), { status: 'existing', ...owner(), lifecycle: 'claimed' })
    reject(() => reopened.claim(owner({ clientId: 'other-device' })), 'duplicate_identity')
    assert.equal(reopened.markOpened(owner()).status, 'opened')
    assert.equal(reopened.markReleased(owner()).status, 'released')
  } finally { reopened.close() }
  const third = openViewIdLedger(path)
  try {
    assert.equal(third.lookup(key(owner())).lifecycle, 'released')
    reject(() => third.markOpened(owner()), 'lifecycle_conflict')
  } finally { third.close() }
}))

test('strict exact object, Unicode, UTF-8 boundaries and invalid UTF-16 are rejected', () => fixture(path => {
  const db = openViewIdLedger(path)
  try {
    reject(() => db.claim({ ...owner(), extra: 5 }), 'invalid_argument')
    reject(() => db.claim({ ...owner(), [Symbol('extra')]: 5 }), 'invalid_argument')
    const hidden = owner()
    Object.defineProperty(hidden, 'hidden', { value: true })
    reject(() => db.claim(hidden), 'invalid_argument')
    reject(() => db.claim({ ...owner(), get userId() { return 'user-1' } }), 'invalid_argument')
    reject(() => db.markOpened({ ...owner(), extra: true }), 'invalid_argument')
    reject(() => db.markReleased({ ...owner(), extra: true }), 'invalid_argument')
    reject(() => db.lookup({ ...key(owner()), extra: true }), 'invalid_argument')
    for (const field of Object.keys(owner())) {
      for (const invalid of ['', '  \n\t ', '\0', 'prefix\0suffix', '\ud800', '\udc00']) {
        reject(() => db.claim(owner({ [field]: invalid })), 'invalid_argument')
      }
      const tooBig = field === 'viewId' ? '😀'.repeat(65) : '😀'.repeat(257)
      reject(() => db.claim(owner({ [field]: tooBig })), 'invalid_argument')
    }
    const valid = owner({ viewId: '😀'.repeat(64), clientId: 'á'.repeat(512) })
    assert.equal(db.claim(valid).status, 'claimed')
    assert.equal(db.markOpened(valid).status, 'opened')
    assert.equal(db.markReleased(valid).status, 'released')
    assert.equal(db.lookup(key(valid)).viewId, valid.viewId)
  } finally { db.close() }
}))

test('file path rejected when relative, NUL, malformed UTF-16 or too long', () => {
  for (const bad of ['relative.sqlite', '\0', '\ud800', '\udfff', 'a'.repeat(4097)]) {
    reject(() => openViewIdLedger(bad), 'invalid_argument')
  }
})

test('two simultaneous connection handles share WAL/FULL and lifecycle truth', () => fixture(path => {
  const a = openViewIdLedger(path)
  const b = openViewIdLedger(path)
  try {
    const physical = new DatabaseSync(path)
    try {
      assert.equal(physical.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
      const synchronous = new DatabaseSync(path)
      try {
        synchronous.exec('PRAGMA synchronous=FULL')
        assert.equal(synchronous.prepare('PRAGMA synchronous').get().synchronous, 2)
      } finally { synchronous.close() }
    } finally { physical.close() }
    assert.equal(a.claim(owner()).status, 'claimed')
    assert.equal(b.claim(owner()).status, 'existing')
    reject(() => b.claim(owner({ clientId: 'rival' })), 'duplicate_identity')
    assert.equal(b.markOpened(owner()).status, 'opened')
    assert.equal(a.lookup(key(owner())).lifecycle, 'opened')
    assert.equal(a.markReleased(owner()).status, 'released')
    assert.equal(b.markReleased(owner()).status, 'existing')
    reject(() => b.markOpened(owner()), 'lifecycle_conflict')
  } finally { a.close(); b.close() }
}))

test('old DB format/schema mismatch, unknown versions, and modified counts fail closed', () => fixture(path => {
  const legacy = new DatabaseSync(path)
  try { legacy.exec('CREATE TABLE old_claims(id TEXT PRIMARY KEY)') }
  finally { legacy.close() }
  reject(() => openViewIdLedger(path), 'schema_mismatch')
}))

test('reopen rejects incompatible user_version without overwriting prior claims', () => fixture(path => {
  const first = openViewIdLedger(path)
  first.claim(owner())
  first.close()
  const physical = new DatabaseSync(path)
  try { physical.exec('PRAGMA user_version=99') }
  finally { physical.close() }
  reject(() => openViewIdLedger(path), 'schema_mismatch')
  const inspector = new DatabaseSync(path)
  try {
    assert.equal(inspector.prepare('SELECT count(*) AS n FROM view_claims').get().n, 1)
    assert.equal(inspector.prepare('PRAGMA user_version').get().user_version, 99)
  } finally { inspector.close() }
}))

test('reopen rejects missing schema, wrong marker, count tampering and corrupted lifecycle', () => {
  for (const mutation of [
    "UPDATE view_meta SET value='foreign' WHERE name='format'",
    "DELETE FROM view_counts WHERE name='claims'",
    "UPDATE view_counts SET value=0 WHERE name='claims'",
    'DROP TABLE view_claims',
    "PRAGMA ignore_check_constraints=ON; UPDATE view_claims SET lifecycle='invalid'",
  ]) {
    fixture(path => {
      const db = openViewIdLedger(path)
      db.claim(owner())
      db.close()
      const physical = new DatabaseSync(path)
      try { physical.exec(mutation) }
      finally { physical.close() }
      const failure = () => openViewIdLedger(path)
      assert.throws(failure, error => error instanceof ViewIdLedgerFault
        && ['schema_mismatch', 'storage_unavailable'].includes(error.type))
    })
  }
})

function raceWorker(path, clientId) {
  return new Promise((resolve, rejectWorker) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./process-worker.mjs', import.meta.url)),
      path, clientId], { stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    let err = ''
    child.stdout.setEncoding('utf8').on('data', part => { output += part })
    child.stderr.setEncoding('utf8').on('data', part => { err += part })
    child.on('error', rejectWorker)
    child.on('close', exit => {
      if (exit !== 0) return rejectWorker(new Error(`worker exited ${exit}: ${err} ${output}`))
      try { resolve(JSON.parse(output.trim())) }
      catch (cause) { rejectWorker(cause) }
    })
  })
}

test('3 independent processes race for one View ID on each of eight fresh databases', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'hh-view-race-'))
  try {
    for (let attempt = 0; attempt < 8; attempt++) {
      const path = join(folder, `${attempt}.sqlite`)
      const results = await Promise.all(['a', 'b', 'c'].map(device => raceWorker(path, `device-${device}`)))
      assert.equal(results.filter(item => item.status === 'claimed').length, 1, JSON.stringify(results))
      assert.equal(results.filter(item => item.type === 'duplicate_identity').length, 2, JSON.stringify(results))
      const winner = results.find(item => item.status === 'claimed')
      const resumed = openViewIdLedger(path)
      try {
        const owned = resumed.lookup({ backendId: 'race-backend', viewId: 'race-view' })
        assert.equal(owned.clientId, winner.clientId)
        assert.equal(owned.lifecycle, 'claimed')
        const { lifecycle, ...claimInput } = owned
        assert.equal(lifecycle, 'claimed')
        assert.equal(resumed.claim(claimInput).status, 'existing')
        reject(() => resumed.claim({ ...claimInput, clientId: 'foreign' }), 'duplicate_identity')
      } finally { resumed.close() }
    }
  } finally { rmSync(folder, { recursive: true, force: true }) }
})
