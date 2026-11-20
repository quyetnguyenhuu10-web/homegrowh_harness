import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openViewIdLedger, ViewIdLedgerFault } from '../dist/ledger.public.js'

test('1,250 WAL/FULL leases across two connections; lifetime monotonic after reopen', () => {
  const folder = mkdtempSync(join(tmpdir(), 'hh-view-stress-'))
  const path = join(folder, 'views.sqlite')
  const left = openViewIdLedger(path)
  const right = openViewIdLedger(path)
  const input = i => ({
    backendId: 'backend', viewId: `view-${i}`, conversationId: `conversation-${i % 11}`,
    userId: `user-${i % 3}`, clientId: `device-${i % 5}`,
  })
  try {
    for (let i = 0; i < 1250; i++) {
      const one = i % 2 ? left : right
      const other = i % 2 ? right : left
      const identity = input(i)
      assert.equal(one.claim(identity).status, 'claimed')
      assert.equal(other.claim(identity).status, 'existing')
      if (i % 3 === 0) {
        assert.equal(other.markOpened(identity).status, 'opened')
        assert.equal(one.markOpened(identity).status, 'existing')
      }
      if (i % 2 === 0) {
        assert.equal(one.markReleased(identity).status, 'released')
        assert.equal(other.markReleased(identity).status, 'existing')
      }
    }
  } finally { left.close(); right.close() }
  const resumed = openViewIdLedger(path)
  try {
    for (let i = 0; i < 1250; i++) {
      const expected = i % 2 === 0 ? 'released' : i % 3 === 0 ? 'opened' : 'claimed'
      const identity = input(i)
      const existing = resumed.lookup({ backendId: identity.backendId, viewId: identity.viewId })
      assert.deepEqual(existing, { ...identity, lifecycle: expected })
      assert.equal(resumed.claim(identity).status, 'existing')
      assert.equal(resumed.claim(identity).lifecycle, expected)
    }
    assert.throws(() => resumed.claim({ ...input(0), userId: 'new-owner' }), error =>
      error instanceof ViewIdLedgerFault && error.type === 'duplicate_identity')
    assert.throws(() => resumed.markOpened(input(0)), error =>
      error instanceof ViewIdLedgerFault && error.type === 'lifecycle_conflict')
  } finally { resumed.close(); rmSync(folder, { recursive: true, force: true }) }
})
