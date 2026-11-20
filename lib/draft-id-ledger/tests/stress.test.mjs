import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openDraftIdLedger, DraftIdLedgerFault } from '../dist/ledger.public.js'

test('1,250 durable claims across two connections; reopen and check immutable owners', () => {
  const folder = mkdtempSync(join(tmpdir(), 'hh-draft-stress-'))
  const file = join(folder, 'stress.sqlite')
  const a = openDraftIdLedger(file)
  const b = openDraftIdLedger(file)
  try {
    for (let i = 0; i < 1250; i++) {
      const input = {
        backendId: 'b', conversationId: `c-${i % 7}`, draftId: `draft-${i}`,
        userId: `owner-${i % 4}`, clientId: `device-${i % 3}`, requestId: `request-${i}`,
        draftInput: { id: `draft-${i}`, conversationId: `c-${i % 7}`, text: `payload-${i} 𐌀` },
      }
      const db = i % 2 === 0 ? a : b
      assert.equal(db.claim(input).status, 'claimed', `claim ${i}`)
      assert.equal((db === a ? b : a).claim(input).status, 'existing', `repeat ${i}`)
    }
  } finally { a.close(); b.close() }
  const reopened = openDraftIdLedger(file)
  try {
    for (let i = 0; i < 1250; i++) {
      const actual = reopened.lookup({ backendId: 'b', conversationId: `c-${i % 7}`, draftId: `draft-${i}` })
      assert.equal(actual.userId, `owner-${i % 4}`)
      assert.equal(actual.clientId, `device-${i % 3}`)
      assert.equal(actual.requestId, `request-${i}`)
      assert.match(actual.fingerprint, /^sha256:[0-9a-f]{64}$/)
    }
    assert.throws(() => reopened.claim({
      backendId: 'b', conversationId: 'c-0', draftId: 'draft-0', userId: 'owner-0',
      clientId: 'device-0', requestId: 'replacement-id',
      draftInput: { id: 'draft-0', conversationId: 'c-0', text: 'payload-0 𐌀' },
    }), error => error instanceof DraftIdLedgerFault && error.type === 'duplicate_identity')
  } finally { reopened.close(); rmSync(folder, { recursive: true, force: true }) }
})
