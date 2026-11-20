import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openViewIdLedger, ViewIdLedgerFault } from '../dist/ledger.public.js'

test('1,250 sequential pages fenced, each immutable request ID remains used across reopen', () => {
  const folder = mkdtempSync(join(tmpdir(), 'hh-view-page-stress-'))
  const file = join(folder, 'view.sqlite')
  const a = openViewIdLedger(file)
  const b = openViewIdLedger(file)
  const owner = { backendId: 'backend', conversationId: 'conversation',
    viewId: 'view', userId: 'user', clientId: 'phone' }
  try {
    a.claim(owner)
    a.markOpened(owner)
    for (let i = 1; i <= 1250; i++) {
      const request = { ...owner, requestId: i, direction: i % 2 ? 'older' : 'newer' }
      const startedBy = i % 2 ? a : b
      const finishedBy = i % 2 ? b : a
      assert.equal(startedBy.beginPage(request).status, 'paging')
      assert.equal(finishedBy.lookup({ backendId: 'backend', viewId: 'view' }).lifecycle, 'paging')
      assert.throws(() => finishedBy.beginPage({ ...request, requestId: i + 1250 }), e =>
        e instanceof ViewIdLedgerFault && e.type === 'lifecycle_conflict')
      assert.equal(finishedBy.finishPage(request).status, 'opened')
    }
  } finally { a.close(); b.close() }
  const reopened = openViewIdLedger(file)
  try {
    assert.equal(reopened.lookup({ backendId: 'backend', viewId: 'view' }).lifecycle, 'opened')
    for (let i = 1; i <= 1250; i++) {
      const request = { ...owner, requestId: i, direction: i % 2 ? 'older' : 'newer' }
      assert.throws(() => reopened.beginPage(request), e =>
        e instanceof ViewIdLedgerFault && e.type === 'lifecycle_conflict')
    }
    assert.equal(reopened.beginPage({ ...owner, requestId: 1251, direction: 'newer' }).status, 'paging')
    reopened.close()
    const lost = openViewIdLedger(file)
    try {
      assert.equal(lost.lookup({ backendId: 'backend', viewId: 'view' }).lifecycle, 'paging')
      assert.throws(() => lost.beginPage({ ...owner, requestId: 1252, direction: 'older' }), e =>
        e instanceof ViewIdLedgerFault && e.type === 'lifecycle_conflict')
      assert.equal(lost.markReleased(owner).status, 'released')
    } finally { lost.close() }
  } finally { reopened.close(); rmSync(folder, { recursive: true, force: true }) }
})
