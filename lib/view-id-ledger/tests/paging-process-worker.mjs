import { openViewIdLedger, ViewIdLedgerFault } from '../dist/ledger.public.js'

const [file, request] = process.argv.slice(2)
let db
try {
  db = openViewIdLedger(file)
  const result = db.beginPage({
    backendId: 'backend', viewId: 'view', conversationId: 'conversation',
    userId: 'user', clientId: 'phone', requestId: Number(request), direction: 'older',
  })
  process.stdout.write(JSON.stringify({ status: result.status, requestId: result.requestId }) + '\n')
} catch (cause) {
  if (!(cause instanceof ViewIdLedgerFault)) throw cause
  process.stdout.write(JSON.stringify({ type: cause.type, requestId: Number(request) }) + '\n')
} finally { db?.close() }
