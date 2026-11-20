import { openViewIdLedger, ViewIdLedgerFault } from '../dist/ledger.public.js'

const [dbFile, clientId] = process.argv.slice(2)
let db
try {
  db = openViewIdLedger(dbFile)
  const claim = db.claim({
    backendId: 'race-backend', conversationId: 'conversation',
    viewId: 'race-view', userId: 'same-owner', clientId,
  })
  process.stdout.write(JSON.stringify({ status: claim.status, clientId }) + '\n')
} catch (cause) {
  if (!(cause instanceof ViewIdLedgerFault)) throw cause
  process.stdout.write(JSON.stringify({ type: cause.type, clientId }) + '\n')
} finally { db?.close() }
