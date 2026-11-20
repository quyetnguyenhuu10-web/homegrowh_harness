import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DraftIdLedgerFault, openDraftIdLedger } from '../dist/ledger.public.js'

test('1,250 queue+confirmation WAL/FULL durable pairs across 2 handles and DB reopen', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hh-confirm-stress-'))
  const file = join(dir, 'stress.sqlite')
  const a = openDraftIdLedger(file)
  const b = openDraftIdLedger(file)
  try {
    for (let i = 0; i < 1250; i++) {
      const conversationId = `conversation-${i % 7}`
      const draftId = `draft-${i}`
      const userId = `owner-${i % 4}`
      const queue = { backendId: 'backend', conversationId, draftId, userId,
        clientId: `queue-device-${i % 3}`, requestId: `queue-${i}`,
        draftInput: { id: draftId, conversationId, text: `request-${i} 🐚` } }
      const confirm = { backendId: 'backend', conversationId, draftId, userId,
        clientId: `confirm-device-${i % 5}`, requestId: `confirm-${i}` }
      const first = i % 2 ? a : b
      const other = i % 2 ? b : a
      assert.equal(first.claim(queue).status, 'claimed', `queue-${i}`)
      assert.equal(other.claim(queue).status, 'existing', `queue-repeat-${i}`)
      assert.equal(other.claimConfirmation(confirm).status, 'claimed', `confirmation-${i}`)
      assert.equal(first.claimConfirmation(confirm).status, 'existing', `confirmation-repeat-${i}`)
    }
  } finally { a.close(); b.close() }
  const reopened = openDraftIdLedger(file)
  try {
    for (let i = 0; i < 1250; i++) {
      const key = { backendId: 'backend', conversationId: `conversation-${i % 7}`, draftId: `draft-${i}` }
      assert.equal(reopened.lookup(key).userId, `owner-${i % 4}`)
      assert.equal(reopened.lookupConfirmation(key).requestId, `confirm-${i}`)
      assert.equal(reopened.lookupConfirmation(key).clientId, `confirm-device-${i % 5}`)
    }
    assert.throws(() => reopened.claimConfirmation({
      backendId: 'backend', conversationId: 'conversation-0', draftId: 'draft-0',
      userId: 'owner-0', clientId: 'confirm-device-0', requestId: 'replayed-with-new-id',
    }), e => e instanceof DraftIdLedgerFault && e.type === 'duplicate_identity')
  } finally { reopened.close(); rmSync(dir, { recursive: true, force: true }) }
})
