import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { DraftIdLedgerFault, openDraftIdLedger } from '../dist/ledger.public.js'

const queue = (opts = {}) => ({
  backendId: 'backend', conversationId: 'conversation', draftId: 'draft',
  userId: 'owner', clientId: 'queue-device', requestId: 'queue-request',
  draftInput: { id: 'draft', conversationId: 'conversation', text: 'From queue 🏁' },
  ...opts,
})

const confirmation = (opts = {}) => ({
  backendId: 'backend', conversationId: 'conversation', draftId: 'draft',
  userId: 'owner', clientId: 'confirm-device', requestId: 'confirm-request',
  ...opts,
})

function fault(call, type) {
  assert.throws(call, error => {
    assert.ok(error instanceof DraftIdLedgerFault, String(error))
    assert.equal(error.type, type)
    return true
  })
}

function temporary(run) {
  const dir = mkdtempSync(join(tmpdir(), 'hh-draft-confirm-'))
  try { return run(join(dir, 'draft.sqlite')) }
  finally { rmSync(dir, { recursive: true, force: true }) }
}

function oldV1(file) {
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE')
    db.exec([
      'CREATE TABLE ledger_meta(name TEXT PRIMARY KEY,value TEXT NOT NULL)',
      'CREATE TABLE ledger_counts(name TEXT PRIMARY KEY,value INTEGER NOT NULL)',
      'CREATE TABLE draft_claims(backend_id TEXT NOT NULL,conversation_id TEXT NOT NULL,'
        + 'draft_id TEXT NOT NULL,user_id TEXT NOT NULL,client_id TEXT NOT NULL,'
        + 'request_id TEXT NOT NULL,fingerprint TEXT NOT NULL,'
        + 'PRIMARY KEY(backend_id,conversation_id,draft_id),'
        + 'UNIQUE(backend_id,user_id,client_id,conversation_id,request_id))',
    ].join(';') + ';')
    const initial = queue()
    const json = JSON.stringify(initial.draftInput)
    const hash = 'sha256:' + createHash('sha256').update(json, 'utf8').digest('hex')
    db.prepare('INSERT INTO draft_claims VALUES (?,?,?,?,?,?,?)').run(
      initial.backendId, initial.conversationId, initial.draftId,
      initial.userId, initial.clientId, initial.requestId, hash)
    db.prepare('INSERT INTO ledger_meta VALUES (?,?)').run('format', 'hh-draft-id-ledger/v1')
    db.prepare('INSERT INTO ledger_counts VALUES (?,?)').run('claims', 1)
    db.exec('PRAGMA user_version=1; COMMIT')
    return hash
  } finally { db.close() }
}

test('confirmation requires an existing queue Draft claim for same backend, scope and owner', () => temporary(file => {
  const db = openDraftIdLedger(file)
  try {
    assert.equal(db.lookupConfirmation({ backendId: 'backend', conversationId: 'conversation', draftId: 'draft' }), null)
    fault(() => db.claimConfirmation(confirmation()), 'missing_claim')
    db.claim(queue())
    fault(() => db.claimConfirmation(confirmation({ userId: 'another-user' })), 'scope_mismatch')
    fault(() => db.claimConfirmation(confirmation({ backendId: 'other-backend' })), 'missing_claim')
    fault(() => db.claimConfirmation(confirmation({ conversationId: 'other-conversation' })), 'missing_claim')
    fault(() => db.claimConfirmation(confirmation({ draftId: 'other-draft' })), 'missing_claim')
    const first = db.claimConfirmation(confirmation())
    assert.deepEqual(first, { status: 'claimed', ...confirmation() })
    assert.deepEqual(db.lookupConfirmation({ backendId: 'backend', conversationId: 'conversation', draftId: 'draft' }),
      confirmation())
    assert.deepEqual(db.claimConfirmation(confirmation()), { ...first, status: 'existing' })
    assert.equal(db.lookup({ backendId: 'backend', conversationId: 'conversation', draftId: 'draft' }).clientId,
      'queue-device')
  } finally { db.close() }
}))

test('same Draft ID confirmation is immutable across clients, users, request IDs and restarts', () => temporary(file => {
  const a = openDraftIdLedger(file)
  a.claim(queue())
  assert.equal(a.claimConfirmation(confirmation()).status, 'claimed')
  fault(() => a.claimConfirmation(confirmation({ clientId: 'second-device' })), 'duplicate_identity')
  fault(() => a.claimConfirmation(confirmation({ requestId: 'new-confirm-id' })), 'duplicate_identity')
  fault(() => a.claimConfirmation(confirmation({ userId: 'another-user' })), 'scope_mismatch')
  a.close()
  const b = openDraftIdLedger(file)
  try {
    assert.equal(b.claimConfirmation(confirmation()).status, 'existing')
    fault(() => b.claimConfirmation(confirmation({ requestId: 'new-confirm-id' })), 'duplicate_identity')
    assert.deepEqual(b.lookupConfirmation({ backendId: 'backend', conversationId: 'conversation', draftId: 'draft' }),
      confirmation())
    assert.deepEqual(Object.keys(b).sort(),
      ['claim', 'claimConfirmation', 'close', 'lookup', 'lookupConfirmation'])
  } finally { b.close() }
}))

test('same outer request ID cannot confirm two Draft IDs within backend conversation', () => temporary(file => {
  const db = openDraftIdLedger(file)
  try {
    db.claim(queue())
    db.claim(queue({ draftId: 'second-draft', requestId: 'queue-2',
      draftInput: { id: 'second-draft', conversationId: 'conversation', text: 'second' } }))
    assert.equal(db.claimConfirmation(confirmation()).status, 'claimed')
    fault(() => db.claimConfirmation(confirmation({ draftId: 'second-draft', clientId: 'other-device' })),
      'duplicate_identity')
    assert.equal(db.lookupConfirmation({ backendId: 'backend', conversationId: 'conversation', draftId: 'second-draft' }), null)
  } finally { db.close() }
}))

test('different backends/conversations own separate confirmation namespaces', () => temporary(file => {
  const db = openDraftIdLedger(file)
  try {
    db.claim(queue())
    db.claim(queue({ backendId: 'backend2' }))
    db.claim(queue({ conversationId: 'conversation2', draftInput: {
      id: 'draft', conversationId: 'conversation2', text: 'cross-conversation' } }))
    assert.equal(db.claimConfirmation(confirmation()).status, 'claimed')
    assert.equal(db.claimConfirmation(confirmation({ backendId: 'backend2' })).status, 'claimed')
    assert.equal(db.claimConfirmation(confirmation({ conversationId: 'conversation2' })).status, 'claimed')
  } finally { db.close() }
}))

test('confirmation validates strict exact own fields, UTF-8 byte bounds, NUL and malformed surrogates', () => temporary(file => {
  const db = openDraftIdLedger(file)
  try {
    db.claim(queue())
    const fields = ['backendId', 'conversationId', 'draftId', 'userId', 'clientId', 'requestId']
    for (const field of fields) {
      const invalid = field === 'draftId' ? '😀'.repeat(65) : 'x'.repeat(1025)
      fault(() => db.claimConfirmation(confirmation({ [field]: invalid })), 'invalid_argument')
      fault(() => db.claimConfirmation(confirmation({ [field]: '\ud800' })), 'invalid_argument')
      fault(() => db.claimConfirmation(confirmation({ [field]: 'bad\0id' })), 'invalid_argument')
    }
    fault(() => db.claimConfirmation({ ...confirmation(), ignored: true }), 'invalid_argument')
    fault(() => db.claimConfirmation({ ...confirmation(), [Symbol('ignored')]: 1 }), 'invalid_argument')
    const withHidden = confirmation()
    Object.defineProperty(withHidden, 'unknown', { value: 'untrusted' })
    fault(() => db.claimConfirmation(withHidden), 'invalid_argument')
    fault(() => db.claimConfirmation({ ...confirmation(), get clientId() { return 'injected' } }), 'invalid_argument')
    fault(() => db.lookupConfirmation({ backendId: 'backend', conversationId: 'conversation', draftId: 'draft', extra: 1 }),
      'invalid_argument')
    fault(() => db.lookupConfirmation({ backendId: 'backend', conversationId: 'conversation', draftId: '\udfff' }),
      'invalid_argument')
    assert.equal(db.lookupConfirmation({ backendId: 'backend', conversationId: 'conversation', draftId: 'draft' }), null)
  } finally { db.close() }
}))

test('v1 queue DB migrates atomically to v2 without changing existing claims', () => temporary(file => {
  const previousHash = oldV1(file)
  const ledger = openDraftIdLedger(file)
  try {
    assert.deepEqual(ledger.lookup({ backendId: 'backend', conversationId: 'conversation', draftId: 'draft' }), {
      backendId: 'backend', conversationId: 'conversation', draftId: 'draft',
      userId: 'owner', clientId: 'queue-device', requestId: 'queue-request', fingerprint: previousHash,
    })
    assert.equal(ledger.claim(queue()).status, 'existing')
    assert.equal(ledger.lookupConfirmation({ backendId: 'backend', conversationId: 'conversation', draftId: 'draft' }), null)
    assert.equal(ledger.claimConfirmation(confirmation()).status, 'claimed')
  } finally { ledger.close() }
  const raw = new DatabaseSync(file)
  try {
    assert.equal(raw.prepare('PRAGMA user_version').get().user_version, 2)
    assert.equal(raw.prepare("SELECT value FROM ledger_meta WHERE name='format'").get().value, 'hh-draft-id-ledger/v2')
    assert.equal(raw.prepare("SELECT value FROM ledger_counts WHERE name='claims'").get().value, 1)
    assert.equal(raw.prepare("SELECT value FROM ledger_counts WHERE name='confirmations'").get().value, 1)
  } finally { raw.close() }
  const reopened = openDraftIdLedger(file)
  try {
    assert.equal(reopened.claimConfirmation(confirmation()).status, 'existing')
    fault(() => reopened.claimConfirmation(confirmation({ requestId: 'retry' })), 'duplicate_identity')
  } finally { reopened.close() }
}))

test('unknown V2 confirmation state is a schema fault; opening must not recreate it', () => temporary(file => {
  const a = openDraftIdLedger(file)
  a.claim(queue())
  a.claimConfirmation(confirmation())
  a.close()
  const db = new DatabaseSync(file)
  try { db.exec('PRAGMA foreign_keys=OFF; DROP TABLE draft_confirmations') }
  finally { db.close() }
  fault(() => openDraftIdLedger(file), 'schema_mismatch')
  const inspector = new DatabaseSync(file)
  try {
    assert.equal(inspector.prepare("SELECT name FROM sqlite_master WHERE name='draft_confirmations'").get(), undefined)
  } finally { inspector.close() }
}))

function processConfirmation(file, requestId, clientId) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./confirm-process-worker.mjs', import.meta.url)),
      file, requestId, clientId], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', part => { stdout += part })
    child.stderr.setEncoding('utf8').on('data', part => { stderr += part })
    child.on('error', reject)
    child.on('close', code => {
      if (code !== 0) return reject(new Error(`child ${code}: ${stderr} ${stdout}`))
      try { resolve(JSON.parse(stdout.trim())) }
      catch (error) { reject(error) }
    })
  })
}

test('3-process confirm race across eight fresh legacy v1 databases: only one first claimant', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hh-confirm-race-'))
  try {
    for (let round = 0; round < 8; round++) {
      const file = join(dir, `${round}.sqlite`)
      oldV1(file)
      const candidates = await Promise.all(['a', 'b', 'c'].map(suffix =>
        processConfirmation(file, `confirm-${suffix}`, `device-${suffix}`)))
      assert.equal(candidates.filter(item => item.status === 'claimed').length, 1, JSON.stringify(candidates))
      assert.equal(candidates.filter(item => item.type === 'duplicate_identity').length, 2, JSON.stringify(candidates))
      const winner = candidates.find(item => item.status === 'claimed')
      const db = openDraftIdLedger(file)
      try {
        assert.equal(db.lookupConfirmation({ backendId: 'backend', conversationId: 'conversation', draftId: 'draft' }).requestId,
          winner.requestId)
        assert.equal(db.claim(queue()).status, 'existing')
        assert.equal(db.claimConfirmation(confirmation({ requestId: winner.requestId,
          clientId: winner.clientId })).status, 'existing')
      } finally { db.close() }
    }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
