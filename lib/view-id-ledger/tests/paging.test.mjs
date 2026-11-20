import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { openViewIdLedger, ViewIdLedgerFault } from '../dist/ledger.public.js'

const identity = (rest = {}) => ({
  backendId: 'backend', conversationId: 'conversation', viewId: 'view',
  userId: 'user', clientId: 'phone', ...rest,
})
const paging = (rest = {}) => ({ ...identity(), requestId: 1, direction: 'older', ...rest })
const key = { backendId: 'backend', viewId: 'view' }

function reject(fn, type) {
  assert.throws(fn, error => error instanceof ViewIdLedgerFault && error.type === type)
}

function fixture(run) {
  const folder = mkdtempSync(join(tmpdir(), 'hh-view-page-'))
  try { return run(join(folder, 'views.sqlite')) }
  finally { rmSync(folder, { recursive: true, force: true }) }
}

function legacyV1(file) {
  const raw = new DatabaseSync(file)
  try {
    raw.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE')
    raw.exec([
      'CREATE TABLE view_meta(name TEXT PRIMARY KEY,value TEXT NOT NULL)',
      'CREATE TABLE view_counts(name TEXT PRIMARY KEY,value INTEGER NOT NULL CHECK(value>=0))',
      'CREATE TABLE view_claims(backend_id TEXT NOT NULL,view_id TEXT NOT NULL,'
        + 'conversation_id TEXT NOT NULL,user_id TEXT NOT NULL,client_id TEXT NOT NULL,'
        + "lifecycle TEXT NOT NULL CHECK(lifecycle IN ('claimed','opened','released'))," 
        + 'PRIMARY KEY(backend_id,view_id))',
    ].join(';') + ';')
    raw.prepare('INSERT INTO view_meta VALUES (?,?)').run('format', 'hh-view-id-ledger/v1')
    raw.prepare('INSERT INTO view_counts VALUES (?,?)').run('claims', 3)
    for (const [suffix, lifecycle] of [['', 'opened'], ['-claimed', 'claimed'], ['-released', 'released']]) {
      raw.prepare('INSERT INTO view_claims VALUES (?,?,?,?,?,?)').run(
        'backend', `view${suffix}`, 'conversation', 'user', 'phone', lifecycle)
    }
    raw.exec('PRAGMA user_version=1; COMMIT')
  } finally { raw.close() }
}

test('beginPage is a durable in-flight fence; duplicate, next request and direction mismatch all fail', () => fixture(file => {
  const db = openViewIdLedger(file)
  try {
    reject(() => db.beginPage(paging()), 'missing_claim')
    db.claim(identity())
    reject(() => db.beginPage(paging()), 'lifecycle_conflict')
    reject(() => db.finishPage(paging()), 'lifecycle_conflict')
    db.markOpened(identity())
    const begin = db.beginPage(paging())
    assert.deepEqual(begin, { status: 'paging', ...identity(), lifecycle: 'paging',
      requestId: 1, direction: 'older' })
    assert.equal(db.lookup(key).lifecycle, 'paging')
    assert.equal(db.claim(identity()).lifecycle, 'paging')
    reject(() => db.beginPage(paging()), 'lifecycle_conflict')
    reject(() => db.beginPage(paging({ requestId: 2 })), 'lifecycle_conflict')
    reject(() => db.beginPage(paging({ direction: 'newer' })), 'duplicate_identity')
    reject(() => db.markOpened(identity()), 'lifecycle_conflict')
    reject(() => db.finishPage(paging({ requestId: 2 })), 'duplicate_identity')
    reject(() => db.finishPage(paging({ direction: 'newer' })), 'duplicate_identity')
    reject(() => db.finishPage(paging({ clientId: 'attacker' })), 'owner_mismatch')
    assert.equal(db.lookup(key).lifecycle, 'paging')
  } finally { db.close() }
}))

test('only trusted exact finishPage returns opened; all previous page IDs are permanently consumed', () => fixture(file => {
  const db = openViewIdLedger(file)
  try {
    db.claim(identity())
    db.markOpened(identity())
    db.beginPage(paging())
    const done = db.finishPage(paging())
    assert.deepEqual(done, { status: 'opened', ...identity(), lifecycle: 'opened',
      requestId: 1, direction: 'older' })
    assert.equal(db.lookup(key).lifecycle, 'opened')
    reject(() => db.beginPage(paging()), 'lifecycle_conflict')
    reject(() => db.beginPage(paging({ direction: 'newer' })), 'duplicate_identity')
    reject(() => db.finishPage(paging()), 'lifecycle_conflict')
    assert.equal(db.beginPage(paging({ requestId: 2, direction: 'newer' })).status, 'paging')
    reject(() => db.beginPage(paging()), 'lifecycle_conflict')
    reject(() => db.finishPage(paging()), 'duplicate_identity')
    assert.equal(db.finishPage(paging({ requestId: 2, direction: 'newer' })).status, 'opened')
    reject(() => db.beginPage(paging({ requestId: 1 })), 'lifecycle_conflict')
  } finally { db.close() }
}))

test('lost Native ACK leaves paging after reopen; no retries or synthetic resync clearance', () => fixture(file => {
  const a = openViewIdLedger(file)
  a.claim(identity())
  a.markOpened(identity())
  a.beginPage(paging({ requestId: 41 }))
  a.close()
  const b = openViewIdLedger(file)
  try {
    assert.equal(b.lookup(key).lifecycle, 'paging')
    reject(() => b.beginPage(paging({ requestId: 41 })), 'lifecycle_conflict')
    reject(() => b.beginPage(paging({ requestId: 42 })), 'lifecycle_conflict')
    reject(() => b.markOpened(identity()), 'lifecycle_conflict')
    // No resync API or background auto-clear exists. Only exact trusted
    // Native receipt may call finishPage; the test does not invent one.
    assert.equal(b.lookup(key).lifecycle, 'paging')
  } finally { b.close() }
}))

test('markReleased can revoke from paging before Native cleanup, even after reopen', () => fixture(file => {
  const db = openViewIdLedger(file)
  db.claim(identity())
  db.markOpened(identity())
  db.beginPage(paging())
  const released = db.markReleased(identity())
  assert.deepEqual(released, { status: 'released', ...identity(), lifecycle: 'released' })
  assert.equal(db.markReleased(identity()).status, 'existing')
  reject(() => db.finishPage(paging()), 'lifecycle_conflict')
  reject(() => db.beginPage(paging({ requestId: 2 })), 'lifecycle_conflict')
  db.close()
  const reopened = openViewIdLedger(file)
  try {
    assert.equal(reopened.lookup(key).lifecycle, 'released')
    assert.equal(reopened.claim(identity()).lifecycle, 'released')
    reject(() => reopened.beginPage(paging({ requestId: 3 })), 'lifecycle_conflict')
    reject(() => reopened.markOpened(identity()), 'lifecycle_conflict')
    assert.equal(reopened.markReleased(identity()).status, 'existing')
  } finally { reopened.close() }
}))

test('strict exact owner, positive safe integer request ID and direction validation', () => fixture(file => {
  const db = openViewIdLedger(file)
  try {
    db.claim(identity())
    db.markOpened(identity())
    for (const requestId of [0, -1, -0, 1.2, 2 ** 53, Number.MAX_SAFE_INTEGER + 1,
      NaN, Infinity, -Infinity, '1', 1n, undefined, null]) {
      reject(() => db.beginPage(paging({ requestId })), 'invalid_argument')
      reject(() => db.finishPage(paging({ requestId })), 'invalid_argument')
    }
    for (const direction of ['up', 'down', '', 'OLDER', null, undefined, 1]) {
      reject(() => db.beginPage(paging({ direction })), 'invalid_argument')
    }
    reject(() => db.beginPage({ ...paging(), hidden: true }), 'invalid_argument')
    reject(() => db.finishPage({ ...paging(), [Symbol('secret')]: 1 }), 'invalid_argument')
    reject(() => db.beginPage({ ...paging(), get direction() { return 'older' } }), 'invalid_argument')
    const bad = paging()
    Object.defineProperty(bad, 'secret', { value: true })
    reject(() => db.beginPage(bad), 'invalid_argument')
    reject(() => db.beginPage(paging({ userId: 'wrong' })), 'owner_mismatch')
    reject(() => db.beginPage(paging({ clientId: '\ud800' })), 'invalid_argument')
    reject(() => db.beginPage(paging({ viewId: '\0' })), 'invalid_argument')
    assert.equal(db.lookup(key).lifecycle, 'opened')
    assert.equal(db.beginPage(paging({ requestId: Number.MAX_SAFE_INTEGER })).status, 'paging')
    assert.equal(db.finishPage(paging({ requestId: Number.MAX_SAFE_INTEGER })).status, 'opened')
  } finally { db.close() }
}))

test('legacy v1 DB upgrades atomically to v2; original owner and lifecycle retained', () => fixture(file => {
  legacyV1(file)
  const db = openViewIdLedger(file)
  try {
    assert.deepEqual(db.lookup(key), { ...identity(), lifecycle: 'opened' })
    assert.equal(db.lookup({ backendId: 'backend', viewId: 'view-claimed' }).lifecycle, 'claimed')
    assert.equal(db.lookup({ backendId: 'backend', viewId: 'view-released' }).lifecycle, 'released')
    assert.equal(db.claim(identity()).status, 'existing')
    reject(() => db.claim(identity({ clientId: 'rogue' })), 'duplicate_identity')
    assert.equal(db.beginPage(paging()).status, 'paging')
    reject(() => db.beginPage(paging({ requestId: 2 })), 'lifecycle_conflict')
    assert.equal(db.finishPage(paging()).status, 'opened')
  } finally { db.close() }
  const raw = new DatabaseSync(file)
  try {
    assert.equal(raw.prepare('PRAGMA user_version').get().user_version, 2)
    assert.equal(raw.prepare("SELECT value FROM view_meta WHERE name='format'").get().value,
      'hh-view-id-ledger/v2')
    assert.equal(raw.prepare("SELECT value FROM view_counts WHERE name='claims'").get().value, 3)
    assert.equal(raw.prepare("SELECT value FROM view_counts WHERE name='pages'").get().value, 1)
    assert.equal(raw.prepare('SELECT count(*) AS n FROM view_page_claims').get().n, 1)
  } finally { raw.close() }
  const after = openViewIdLedger(file)
  try {
    reject(() => after.beginPage(paging()), 'lifecycle_conflict')
    assert.equal(after.beginPage(paging({ requestId: 3, direction: 'newer' })).status, 'paging')
  } finally { after.close() }
}))

test('v1 format mismatch fails closed without upgrading/destroying existing data', () => fixture(file => {
  legacyV1(file)
  const raw = new DatabaseSync(file)
  try { raw.exec("UPDATE view_meta SET value='foreign' WHERE name='format'") }
  finally { raw.close() }
  reject(() => openViewIdLedger(file), 'schema_mismatch')
  const inspector = new DatabaseSync(file)
  try {
    assert.equal(inspector.prepare('PRAGMA user_version').get().user_version, 1)
    assert.equal(inspector.prepare('SELECT count(*) AS n FROM view_claims').get().n, 3)
    assert.equal(inspector.prepare("SELECT name FROM sqlite_master WHERE name='view_page_claims'").get(), undefined)
  } finally { inspector.close() }
}))

test('corrupted v1 paging lifecycle cannot silently migrate to v2 without a journal', () => fixture(file => {
  legacyV1(file)
  const raw = new DatabaseSync(file)
  try { raw.exec("PRAGMA ignore_check_constraints=ON; UPDATE view_claims SET lifecycle='paging' WHERE view_id='view'") }
  finally { raw.close() }
  reject(() => openViewIdLedger(file), 'schema_mismatch')
  const preserved = new DatabaseSync(file)
  try {
    assert.equal(preserved.prepare('PRAGMA user_version').get().user_version, 1)
    assert.equal(preserved.prepare('SELECT count(*) AS n FROM view_claims').get().n, 3)
    assert.equal(preserved.prepare("SELECT name FROM sqlite_master WHERE name='view_page_claims'").get(), undefined)
  } finally { preserved.close() }
}))

test('v2 missing/tampered paging journal, page counter, bad state and phase mismatch fail closed', () => {
  for (const corruption of [
    'DROP TABLE view_page_claims',
    'DROP INDEX view_pages_one_pending',
    "DELETE FROM view_counts WHERE name='pages'",
    "UPDATE view_counts SET value=0 WHERE name='pages'",
    "PRAGMA ignore_check_constraints=ON; UPDATE view_page_claims SET direction='elsewhere'",
    "UPDATE view_claims SET lifecycle='opened' WHERE view_id='view'",
    "PRAGMA foreign_keys=OFF; UPDATE view_page_claims SET view_id='nonexistent'",
  ]) {
    fixture(file => {
      const db = openViewIdLedger(file)
      db.claim(identity())
      db.markOpened(identity())
      db.beginPage(paging())
      db.close()
      const raw = new DatabaseSync(file)
      try { raw.exec(corruption) }
      finally { raw.close() }
      reject(() => openViewIdLedger(file), 'schema_mismatch')
    })
  }
})

function processPage(file, requestId) {
  return new Promise((resolve, rejectWorker) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./paging-process-worker.mjs', import.meta.url)),
      file, String(requestId)], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', part => { stdout += part })
    child.stderr.setEncoding('utf8').on('data', part => { stderr += part })
    child.on('error', rejectWorker)
    child.on('close', exit => {
      if (exit !== 0) return rejectWorker(new Error(`worker exit ${exit}: ${stderr} ${stdout}`))
      try { resolve(JSON.parse(stdout.trim())) }
      catch (cause) { rejectWorker(cause) }
    })
  })
}

test('8 independent v1 migration races by 3 processes: exactly one page fence wins each time', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'hh-view-page-race-'))
  try {
    for (let round = 0; round < 8; round++) {
      const file = join(folder, `${round}.sqlite`)
      legacyV1(file)
      const results = await Promise.all([11, 12, 13].map(id => processPage(file, id)))
      assert.equal(results.filter(value => value.status === 'paging').length, 1, JSON.stringify(results))
      assert.equal(results.filter(value => value.type === 'lifecycle_conflict').length, 2, JSON.stringify(results))
      const db = openViewIdLedger(file)
      try {
        assert.equal(db.lookup(key).lifecycle, 'paging')
        const committed = db.markReleased(identity())
        assert.equal(committed.lifecycle, 'released')
      } finally { db.close() }
    }
  } finally { rmSync(folder, { recursive: true, force: true }) }
})
