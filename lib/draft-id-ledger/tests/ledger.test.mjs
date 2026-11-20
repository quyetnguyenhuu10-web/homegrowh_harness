import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { openDraftIdLedger, DraftIdLedgerFault } from '../dist/ledger.public.js'

function fixture(run) {
  const folder = mkdtempSync(join(tmpdir(), 'hh-draft-ids-'))
  const path = join(folder, 'claims.sqlite')
  try { return run(path) }
  finally { rmSync(folder, { recursive: true, force: true }) }
}

function claim(override = {}) {
  return {
    backendId: 'backend', userId: 'user', clientId: 'phone-1',
    conversationId: 'conversation', requestId: 'request-1', draftId: 'draft-1',
    draftInput: { id: 'draft-1', conversationId: 'conversation', text: 'Đúng nguyên văn 👋' },
    ...override,
  }
}

function reject(action, type) {
  assert.throws(action, error => {
    assert.ok(error instanceof DraftIdLedgerFault, `expected DraftIdLedgerFault, got ${error}`)
    assert.equal(error.type, type)
    assert.equal(error.source, 'draft_id_ledger')
    assert.ok(Array.isArray(error.data))
    assert.ok(Array.isArray(error.causes))
    return true
  })
}

test('first claim persists, exact replay exists, canonical JSON order and Unicode are stable', () => fixture(path => {
  const ledger = openDraftIdLedger(path)
  try {
    const a = claim()
    const first = ledger.claim(a)
    assert.equal(first.status, 'claimed')
    assert.match(first.fingerprint, /^sha256:[0-9a-f]{64}$/)
    const equivalent = claim({ draftInput: { text: a.draftInput.text, conversationId: 'conversation', id: 'draft-1' } })
    assert.deepEqual(ledger.claim(equivalent), { ...first, status: 'existing' })
    assert.deepEqual(ledger.lookup({ backendId: 'backend', conversationId: 'conversation', draftId: 'draft-1' }),
      Object.fromEntries(Object.entries(first).filter(([key]) => key !== 'status')))
    assert.equal(ledger.lookup({ backendId: 'backend', conversationId: 'unknown', draftId: 'draft-1' }), null)
    assert.ok(!JSON.stringify(first).includes(a.draftInput.text))
    assert.ok(!JSON.stringify(ledger.lookup({ backendId: 'backend', conversationId: 'conversation', draftId: 'draft-1' }))
      .includes(a.draftInput.text))
    assert.ok(!readFileSync(path).includes(Buffer.from(a.draftInput.text)))
  } finally { ledger.close() }
}))

test('reused draft ID cannot change request, client, user or payload', () => fixture(path => {
  const ledger = openDraftIdLedger(path)
  try {
    ledger.claim(claim())
    reject(() => ledger.claim(claim({ requestId: 'different-request' })), 'duplicate_identity')
    reject(() => ledger.claim(claim({ clientId: 'phone-2' })), 'duplicate_identity')
    reject(() => ledger.claim(claim({ userId: 'another-user' })), 'duplicate_identity')
    reject(() => ledger.claim(claim({ draftInput: { id: 'draft-1', conversationId: 'conversation',
      text: 'Đúng nguyên văn 👋 ' } })), 'body_mismatch')
    reject(() => ledger.claim(claim({ draftInput: { id: 'draft-1', conversationId: 'conversation',
      text: 'đúng nguyên văn 👋' } })), 'body_mismatch')
    reject(() => ledger.claim(claim({ draftId: 'draft-2', draftInput: {
      id: 'draft-2', conversationId: 'conversation', text: 'text khác' } })), 'duplicate_identity')
    assert.equal(ledger.claim(claim()).status, 'existing')
  } finally { ledger.close() }
}))

test('strict exact outer/inner shapes, scope, empty, NUL and malformed UTF-16 fail before SQLite claim', () => fixture(path => {
  const ledger = openDraftIdLedger(path)
  try {
    reject(() => ledger.claim({ ...claim(), arbitrary: 'extra' }), 'invalid_argument')
    reject(() => ledger.claim({ ...claim(), draftInput: { ...claim().draftInput, extra: true } }), 'invalid_argument')
    const hiddenKey = claim()
    Object.defineProperty(hiddenKey, 'unexpected', { value: 5 })
    reject(() => ledger.claim(hiddenKey), 'invalid_argument')
    reject(() => ledger.claim({ ...claim(), [Symbol('extra')]: 'ignored' }), 'invalid_argument')
    reject(() => ledger.claim({ ...claim(), draftInput: {
      id: 'draft-1', conversationId: 'conversation', get text() { return 'side effect' },
    } }), 'invalid_argument')
    reject(() => ledger.claim({ ...claim(), draftInput: { ...claim().draftInput, id: 'foreign' } }), 'scope_mismatch')
    reject(() => ledger.claim({ ...claim(), draftInput: { ...claim().draftInput, conversationId: 'foreign' } }), 'scope_mismatch')
    for (const text of ['', '   \t\n', '\0', 'valid\0hidden', '\ud800', '\udc00', 'a'.repeat(65537)]) {
      reject(() => ledger.claim(claim({ draftInput: { ...claim().draftInput, text } })), 'invalid_draft_input')
    }
    for (const draftId of ['', '\0', '\ud800', '\udc00', 'á'.repeat(129), '😀'.repeat(65)]) {
      reject(() => ledger.claim(claim({ draftId, draftInput: { ...claim().draftInput, id: draftId } })), 'invalid_argument')
    }
    for (const [field, raw] of [['backendId', '\0'], ['userId', '\ud800'], ['clientId', ''],
      ['conversationId', 'x'.repeat(1025)], ['requestId', '\udfff']]) {
      reject(() => ledger.claim(claim({ [field]: raw })), 'invalid_argument')
    }
    reject(() => ledger.lookup({ backendId: 'backend', conversationId: 'conversation', draftId: 'draft-1', ignored: true }),
      'invalid_argument')
    assert.equal(ledger.lookup({ backendId: 'backend', conversationId: 'conversation', draftId: 'draft-1' }), null)
  } finally { ledger.close() }
}))

test('boundary: 256-byte Unicode draft ID and 65536-byte text accepted unchanged', () => fixture(path => {
  const ledger = openDraftIdLedger(path)
  try {
    const id = '😀'.repeat(64)
    const text = 'x'.repeat(65536)
    const input = claim({ draftId: id, draftInput: { id, conversationId: 'conversation', text } })
    assert.equal(ledger.claim(input).status, 'claimed')
    assert.equal(ledger.claim(input).status, 'existing')
    const { fingerprint } = ledger.lookup({ backendId: 'backend', conversationId: 'conversation', draftId: id })
    assert.match(fingerprint, /^sha256:[0-9a-f]{64}$/)
  } finally { ledger.close() }
}))

test('same Draft ID may be separately claimed in another backend or conversation', () => fixture(path => {
  const ledger = openDraftIdLedger(path)
  try {
    assert.equal(ledger.claim(claim()).status, 'claimed')
    assert.equal(ledger.claim(claim({ backendId: 'backend-2' })).status, 'claimed')
    assert.equal(ledger.claim(claim({ conversationId: 'conversation-2',
      draftInput: { ...claim().draftInput, conversationId: 'conversation-2' } })).status, 'claimed')
    assert.equal(ledger.lookup({ backendId: 'backend', conversationId: 'conversation-2', draftId: 'draft-1' }).conversationId,
      'conversation-2')
  } finally { ledger.close() }
}))

test('orphan claim remains permanent across close/reopen; no delete/retry/release API', () => fixture(path => {
  const first = openDraftIdLedger(path)
  const orphan = first.claim(claim())
  assert.equal(orphan.status, 'claimed')
  assert.deepEqual(Object.keys(first).sort(), [
    'claim', 'claimConfirmation', 'close', 'lookup', 'lookupConfirmation',
  ])
  first.close()
  first.close()
  reject(() => first.claim(claim()), 'closed')
  reject(() => first.lookup({ backendId: 'backend', conversationId: 'conversation', draftId: 'draft-1' }), 'closed')
  const resumed = openDraftIdLedger(path)
  try {
    assert.equal(resumed.claim(claim()).status, 'existing')
    reject(() => resumed.claim(claim({ requestId: 'new-request' })), 'duplicate_identity')
    assert.equal(resumed.lookup({ backendId: 'backend', conversationId: 'conversation', draftId: 'draft-1' }).requestId,
      orphan.requestId)
  } finally { resumed.close() }
}))

test('two open SQLite connections serialize writes and preserve foreign owner', () => fixture(path => {
  const one = openDraftIdLedger(path)
  const two = openDraftIdLedger(path)
  try {
    const state = new DatabaseSync(path)
    try {
      assert.equal(state.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
      assert.equal(state.prepare('PRAGMA synchronous').get().synchronous, 2)
    } finally { state.close() }
    assert.equal(one.claim(claim()).status, 'claimed')
    assert.equal(two.claim(claim()).status, 'existing')
    reject(() => two.claim(claim({ requestId: 'rival' })), 'duplicate_identity')
    assert.equal(two.lookup({ backendId: 'backend', conversationId: 'conversation', draftId: 'draft-1' }).requestId,
      'request-1')
    assert.equal(two.claim(claim({ requestId: 'request-2', draftId: 'draft-2',
      draftInput: { id: 'draft-2', conversationId: 'conversation', text: 'draft-2' } })).status, 'claimed')
    assert.equal(one.lookup({ backendId: 'backend', conversationId: 'conversation', draftId: 'draft-2' }).requestId,
      'request-2')
  } finally { one.close(); two.close() }
}))

test('open rejects invalid paths and a different SQLite schema version', () => fixture(path => {
  reject(() => openDraftIdLedger('relative.sqlite'), 'invalid_argument')
  reject(() => openDraftIdLedger('\0'), 'invalid_argument')
  const ledger = openDraftIdLedger(path)
  ledger.close()
  const db = new DatabaseSync(path)
  try { db.exec('PRAGMA user_version=17') }
  finally { db.close() }
  reject(() => openDraftIdLedger(path), 'schema_mismatch')
}))

function startWorker(path, requestId) {
  return new Promise((resolve, rejectWorker) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./process-worker.mjs', import.meta.url)), path, requestId], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
    child.on('error', rejectWorker)
    child.on('close', (code) => {
      if (code !== 0) return rejectWorker(new Error(`worker exited ${code}: ${stderr} ${stdout}`))
      try { resolve(JSON.parse(stdout.trim())) }
      catch (error) { rejectWorker(error) }
    })
  })
}

test('three Node processes race on eight brand-new DBs: exactly one immutable claim wins each time', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'hh-draft-process-'))
  try {
    for (let round = 0; round < 8; round++) {
      const path = join(folder, `first-open-${round}.sqlite`)
      const results = await Promise.all(['request-a', 'request-b', 'request-c'].map(id => startWorker(path, id)))
      assert.equal(results.filter(result => result.status === 'claimed').length, 1, JSON.stringify(results))
      assert.equal(results.filter(result => result.type === 'duplicate_identity').length, 2, JSON.stringify(results))
      const ledger = openDraftIdLedger(path)
      try {
        const winner = results.find(result => result.status === 'claimed')
        const stored = ledger.lookup({ backendId: 'backend', conversationId: 'conversation', draftId: 'race' })
        assert.equal(stored.requestId, winner.requestId)
        assert.equal(ledger.claim({ ...claim(), clientId: 'phone', requestId: winner.requestId, draftId: 'race',
          draftInput: { id: 'race', conversationId: 'conversation', text: 'race body' } }).status, 'existing')
      } finally { ledger.close() }
    }
  } finally { rmSync(folder, { recursive: true, force: true }) }
})
