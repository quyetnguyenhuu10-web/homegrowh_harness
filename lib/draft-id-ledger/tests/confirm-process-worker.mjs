import { DraftIdLedgerFault, openDraftIdLedger } from '../dist/ledger.public.js'

const [file, requestId, clientId] = process.argv.slice(2)
let db
try {
  db = openDraftIdLedger(file)
  const receipt = db.claimConfirmation({
    backendId: 'backend', conversationId: 'conversation', draftId: 'draft',
    userId: 'owner', clientId, requestId,
  })
  process.stdout.write(JSON.stringify({ status: receipt.status, requestId, clientId }) + '\n')
} catch (cause) {
  if (!(cause instanceof DraftIdLedgerFault)) throw cause
  process.stdout.write(JSON.stringify({ type: cause.type, requestId, clientId }) + '\n')
} finally { db?.close() }
