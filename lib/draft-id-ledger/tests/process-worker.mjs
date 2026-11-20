import { openDraftIdLedger, DraftIdLedgerFault } from '../dist/ledger.public.js'

const [file, requestId] = process.argv.slice(2)
let ledger
try {
  ledger = openDraftIdLedger(file)
  const result = ledger.claim({
    backendId: 'backend', userId: 'user', clientId: 'phone',
    conversationId: 'conversation', requestId, draftId: 'race',
    draftInput: { id: 'race', conversationId: 'conversation', text: 'race body' },
  })
  process.stdout.write(JSON.stringify({ status: result.status, requestId }) + '\n')
} catch (error) {
  if (!(error instanceof DraftIdLedgerFault)) throw error
  process.stdout.write(JSON.stringify({ type: error.type, requestId }) + '\n')
} finally { ledger?.close() }
