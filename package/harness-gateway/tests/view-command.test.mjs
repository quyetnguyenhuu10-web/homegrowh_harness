import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { canonicalJson } from '@hh/sequence-replay'
import { openSequenceJournal } from '@hh/sequence-journal'
import { openGatewayTransport } from '../dist/gateway.public.js'
import { openViewCommandTransport, ViewCommandFault } from '../dist/view_command.public.js'

const route = (clientId = 'device-1', changes = {}) => ({
  userId: 'user', clientId, backendId: 'backend', conversationId: 'conversation',
  streamEpoch: 'epoch', priorityLane: 'start', ...changes,
})
const command = (pageRequestId = 1, direction = 'older', viewId = 'view-1') => ({
  method: 'view_page', conversationId: 'conversation', viewId, pageRequestId, direction,
})

function failure(kind) {
  return error => error instanceof ViewCommandFault && error.type === kind
}
function digest(value) {
  return 'sha256:' + createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex')
}
function fixture(fn) {
  return test(fn.name, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hh-view-command-'))
    const dbFile = join(dir, 'journal.sqlite')
    const adapters = []
    function open(viewPage) {
      const adapter = openViewCommandTransport({ dbFile, viewPage })
      adapters.push(adapter)
      return adapter
    }
    try { await fn({ dbFile, open }) }
    finally {
      for (const adapter of adapters) adapter.close()
      rmSync(dir, { force: true, recursive: true })
    }
  })
}

async function staged(adapter, r, messageId, sent) {
  const app = adapter.publishClientPage(r, messageId, sent)
  const accepted = await adapter.receiveClientPage(r, app)
  assert.equal(accepted.unresolved, null)
  assert.equal(accepted.settled.length, 1)
  assert.equal(accepted.settled[0].state, 'applied')
  const forwarding = JSON.parse(accepted.settled[0].resultJson)
  assert.equal(forwarding.status, 'forwarded')
  const backend = adapter.outgoingReceipt(r, 'gateway_to_backend', forwarding.requestId)
  assert.equal(backend.sequence, forwarding.backendSequence)
  assert.equal(backend.body.clientId, r.clientId)
  assert.equal(backend.body.clientMessageId, messageId)
  assert.equal(backend.body.requestId, backend.messageId)
  return { app, backend }
}

fixture(async function four_hop_view_page_is_a_device_only_transport_receipt_not_render({ open }) {
  const calls = []
  const adapter = open(async request => {
    calls.push(request)
    return { status: 'applied', viewId: request.viewId,
      pageRequestId: request.pageRequestId, direction: request.direction }
  })
  const owner = route()
  const { app, backend } = await staged(adapter, owner, 'client-page-1', command())
  assert.equal(app.sequence, '1')
  assert.equal(backend.sequence, '1')
  const done = await adapter.receiveBackendPage(owner, backend)
  assert.equal(done.cursor, '1')
  assert.equal(done.unresolved, null)
  assert.equal(done.settled[0].state, 'applied')
  assert.deepEqual(calls, [{
    userId: 'user', backendId: 'backend', clientId: 'device-1',
    conversationId: 'conversation', viewId: 'view-1',
    requestId: backend.messageId, pageRequestId: 1, direction: 'older',
  }])
  assert.equal(adapter.replayOutgoing(owner, 'backend_to_gateway', '0').events.length, 0)
  assert.equal(adapter.replayOutgoing(owner, 'gateway_to_app', '0').events.length, 0)
  const ack = adapter.publishVerifiedPageReceipt(owner, backend.messageId)
  assert.equal(ack.sequence, '1')
  assert.deepEqual(ack.body, {
    type: 'view_page_receipt', requestId: backend.messageId,
    conversationId: 'conversation', clientId: 'device-1',
    viewId: 'view-1', pageRequestId: 1, direction: 'older',
  })
  const relayed = await adapter.receiveBackendReceipt(owner, ack)
  assert.equal(relayed.settled[0].state, 'applied')
  const outbound = adapter.replayOutgoing(owner, 'gateway_to_app', '0').events
  assert.equal(outbound.length, 1)
  assert.deepEqual(outbound[0].body, ack.body)
  const delivered = []
  const applied = await adapter.receiveClientReceipt(owner, outbound[0], data => delivered.push(data))
  assert.equal(applied.settled[0].state, 'applied')
  assert.deepEqual(delivered, [ack.body])
  assert.equal(calls.length, 1)
  for (const hop of ['app_to_gateway', 'gateway_to_backend',
    'backend_to_gateway', 'gateway_to_app']) {
    assert.equal(adapter.incomingCursor(owner, hop), '1')
    const packet = adapter.replayOutgoing(owner, hop, '0').events[0]
    assert.equal(packet.sequence, '1')
    const receipt = adapter.incomingReceipt(owner, hop, packet.messageId)
    assert.equal(receipt.state, 'applied')
    assert.equal(packet.bodyHash, digest(packet.body))
    assert.equal(adapter.acknowledge(owner, hop, 'device-1', '1'), '1')
    assert.equal(adapter.acknowledged(owner, hop, 'device-1'), '1')
  }
})

fixture(async function no_implicit_native_dispatch_without_server_callback_and_no_priority_bypass({ dbFile, open }) {
  assert.throws(() => openViewCommandTransport({ dbFile }), failure('invalid_argument'))
  const adapter = open(async request => ({ status: 'applied', viewId: request.viewId,
    pageRequestId: request.pageRequestId, direction: request.direction }))
  for (const lane of ['stop', 'intervention', 'pause', undefined]) {
    assert.throws(() => adapter.publishClientPage(route('phone', { priorityLane: lane }),
      'id', command()), failure('scope_mismatch'))
  }
  assert.equal(typeof adapter.receiveBackendPage, 'function')
  // Independent P3 proof deliberately does NOT export any scheduler, HTTP
  // gateway or native pager; Server must schedule before invoking this API.
  assert.equal('dispatchOne' in adapter, false)
  assert.equal('http' in adapter, false)
  assert.equal('openNativeView' in adapter, false)
  const existingGateway = openGatewayTransport({ dbFile, backend: {
    async editDraft(input) { return { status: 'applied', text: input.text } },
    async pause() { return { accepted: true } },
    async cancel() { return { accepted: true } },
  } })
  try {
    const stop = { ...route(), priorityLane: 'stop' }
    const envelope = existingGateway.publishClientCommand(stop, 'stop-1',
      { method: 'cancel', conversationId: stop.conversationId })
    assert.equal(envelope.sequence, '1')
    assert.equal((await existingGateway.receiveClientCommand(stop, envelope)).settled[0].state, 'applied')
    assert.equal(adapter.replayOutgoing(route(), 'app_to_gateway', '0').events.length, 0)
    assert.equal(existingGateway.replayOutgoing(stop, 'app_to_gateway', '0').events.length, 1)
  } finally { existingGateway.close() }
})

fixture(async function forwarded_backend_packet_cannot_invoke_native_before_applied_client_ingress({ dbFile, open }) {
  let nativeCalls = 0
  const adapter = open(async input => {
    nativeCalls++
    return { status: 'applied', viewId: input.viewId,
      pageRequestId: input.pageRequestId, direction: input.direction }
  })
  const owner = route('device')
  const app = adapter.publishClientPage(owner, 'client-message', command())
  const forwardingId = 'view-request:' + digest([
    owner.userId, owner.clientId, owner.backendId, owner.conversationId,
    owner.streamEpoch, 'client-message',
  ]).slice(7)
  const raw = openSequenceJournal(dbFile)
  let backend
  try {
    const record = raw.appendOutgoing({
      direction: 'gateway_to_backend', streamId: app.streamId, streamEpoch: app.streamEpoch,
    }, forwardingId, canonicalJson({ ...command(), clientId: owner.clientId,
      clientMessageId: 'client-message', requestId: forwardingId }))
    backend = { streamId: record.streamId, streamEpoch: record.streamEpoch,
      sequence: record.sequence, messageId: record.messageId, bodyHash: record.bodyHash,
      body: JSON.parse(record.bodyJson) }
  } finally { raw.close() }
  await assert.rejects(adapter.receiveBackendPage(owner, backend), failure('missing_backend_proof'))
  assert.equal(nativeCalls, 0)
  assert.equal(adapter.incomingReceipt(owner, 'gateway_to_backend', forwardingId), null)
  // This is an intentionally orphaned, manually injected low-level outbox.
  // App forwarding cannot erase/replay it to manufacture Native acceptance.
})

fixture(async function wrong_device_backend_conversation_user_epoch_and_route_claim_cannot_enter_any_hop({ open }) {
  const adapter = open(async req => ({ status: 'applied', viewId: req.viewId,
    pageRequestId: req.pageRequestId, direction: req.direction }))
  const r = route('phone-a')
  const { app, backend } = await staged(adapter, r, 'page-a', command())
  for (const changed of [
    { clientId: 'phone-b' }, { userId: 'other' }, { backendId: 'another' },
    { conversationId: 'another' }, { streamEpoch: 'other-epoch' },
  ]) {
    const attacker = { ...r, ...changed }
    await assert.rejects(adapter.receiveClientPage(attacker, app), failure('scope_mismatch'))
    await assert.rejects(adapter.receiveBackendPage(attacker, backend), failure('scope_mismatch'))
    assert.equal(adapter.replayOutgoing(attacker, 'gateway_to_app', '0').events.length, 0)
  }
  assert.equal(adapter.incomingCursor(r, 'gateway_to_backend'), '0')
  assert.equal((await adapter.receiveBackendPage(r, backend)).settled[0].state, 'applied')
  const receipt = adapter.publishVerifiedPageReceipt(r, backend.messageId)
  for (const attacker of [route('phone-b'), route('phone-a', { userId: 'other' })]) {
    await assert.rejects(adapter.receiveBackendReceipt(attacker, receipt), failure('scope_mismatch'))
  }
  await adapter.receiveBackendReceipt(r, receipt)
  const outbound = adapter.outgoingReceipt(r, 'gateway_to_app', receipt.messageId)
  await assert.rejects(adapter.receiveClientReceipt(route('phone-b'), outbound, () => {}),
    failure('scope_mismatch'))
})

fixture(async function strict_client_command_bodies_and_forwarded_identity_fail_before_native({ open }) {
  let calls = 0
  const adapter = open(async req => {
    calls++
    return { status: 'applied', viewId: req.viewId,
      pageRequestId: req.pageRequestId, direction: req.direction }
  })
  const r = route('phone')
  const malformed = [
    { ...command(), clientId: 'forged' }, { ...command(), userId: 'forged' },
    { ...command(), backendId: 'forged' }, { ...command(), priority: 'P0' },
    { ...command(), requestId: 'forged' }, { ...command(), pageRequestId: 0 },
    { ...command(), pageRequestId: 2 ** 53 }, { ...command(), pageRequestId: '1' },
    { ...command(), direction: 'backwards' }, { ...command(), viewId: '\ud800' },
    { ...command(), conversationId: 'other' }, { ...command(), viewId: '\0' },
  ]
  for (const value of malformed)
    assert.throws(() => adapter.publishClientPage(r, 'unsafe', value),
      error => error instanceof ViewCommandFault)
  const accessors = { ...command() }
  Object.defineProperty(accessors, 'secret', { value: 'secret' })
  assert.throws(() => adapter.publishClientPage(r, 'hidden', accessors), failure('invalid_argument'))
  const symbols = { ...command(), [Symbol('hidden')]: true }
  assert.throws(() => adapter.publishClientPage(r, 'symbol', symbols), failure('invalid_argument'))
  const withGetter = { ...command(), get viewId() { return 'wrong' } }
  assert.throws(() => adapter.publishClientPage(r, 'accessor', withGetter), failure('invalid_argument'))
  const { backend } = await staged(adapter, r, 'correct', command())
  const poisoned = { ...backend, body: { ...backend.body, clientId: 'attacker' } }
  await assert.rejects(adapter.receiveBackendPage(r, poisoned), failure('body_mismatch'))
  const trustedHashTamper = { ...backend, body: poisoned.body, bodyHash: digest(poisoned.body) }
  // SHA is self-consistent, but the stored immutable outbox still differs.
  await assert.rejects(adapter.receiveBackendPage(r, trustedHashTamper), failure('body_mismatch'))
  assert.equal(calls, 0)
  assert.equal(adapter.incomingCursor(r, 'gateway_to_backend'), '0')
})

fixture(async function changed_payload_on_same_client_message_id_and_forged_transport_receipt_fail_closed({ open }) {
  let calls = 0
  const adapter = open(async req => {
    calls++
    return { status: 'applied', viewId: req.viewId,
      pageRequestId: req.pageRequestId, direction: req.direction }
  })
  const r = route()
  const first = adapter.publishClientPage(r, 'single', command())
  assert.equal(adapter.publishClientPage(r, 'single', command()).sequence, first.sequence)
  assert.throws(() => adapter.publishClientPage(r, 'single', command(2)),
    error => error?.type === 'body_mismatch')
  const malformed = { ...first, body: { ...first.body, direction: 'newer' } }
  await assert.rejects(adapter.receiveClientPage(r, malformed), failure('body_mismatch'))
  const accepted = await adapter.receiveClientPage(r, first)
  assert.equal(accepted.settled.length, 1)
  const forwardId = JSON.parse(accepted.settled[0].resultJson).requestId
  assert.throws(() => adapter.publishVerifiedPageReceipt(r, forwardId),
    failure('missing_backend_proof'))
  const backend = adapter.outgoingReceipt(r, 'gateway_to_backend', forwardId)
  await adapter.receiveBackendPage(r, backend)
  const receipt = adapter.publishVerifiedPageReceipt(r, forwardId)
  const fakeReceipt = { ...receipt, body: { ...receipt.body, direction: 'newer' },
    bodyHash: digest({ ...receipt.body, direction: 'newer' }) }
  // Immutable outbox binding rejects the recomputed SHA before proof comparison.
  await assert.rejects(adapter.receiveBackendReceipt(r, fakeReceipt), failure('body_mismatch'))
  assert.equal(adapter.incomingCursor(r, 'backend_to_gateway'), '0')
  await adapter.receiveBackendReceipt(r, receipt)
  assert.equal(calls, 1)
})

fixture(async function matching_backend_proof_cannot_replace_missing_or_misordered_receipt_outbox({ open }) {
  let calls = 0
  const adapter = open(async request => {
    calls++
    return { status: 'applied', viewId: request.viewId,
      pageRequestId: request.pageRequestId, direction: request.direction }
  })
  const r = route('phone-a')
  const { backend } = await staged(adapter, r, 'exact-receipt', command(3, 'newer'))
  await adapter.receiveBackendPage(r, backend)
  const receiptBody = {
    type: 'view_page_receipt', requestId: backend.messageId,
    conversationId: r.conversationId, clientId: r.clientId,
    viewId: 'view-1', pageRequestId: 3, direction: 'newer',
  }
  const missingOutbox = {
    streamId: backend.streamId, streamEpoch: backend.streamEpoch,
    sequence: '1', messageId: 'view-receipt:' + backend.messageId,
    bodyHash: digest(receiptBody), body: receiptBody,
  }
  await assert.rejects(adapter.receiveBackendReceipt(r, missingOutbox),
    failure('missing_backend_proof'))
  assert.equal(adapter.incomingCursor(r, 'backend_to_gateway'), '0')
  assert.equal(adapter.replayOutgoing(r, 'gateway_to_app', '0').events.length, 0)
  const actual = adapter.publishVerifiedPageReceipt(r, backend.messageId)
  assert.deepEqual(actual, missingOutbox)
  await assert.rejects(adapter.receiveBackendReceipt(r, { ...actual, sequence: '2' }),
    failure('body_mismatch'))
  assert.equal(adapter.incomingCursor(r, 'backend_to_gateway'), '0')
  assert.equal((await adapter.receiveBackendReceipt(r, actual)).settled.length, 1)
  const appPacket = adapter.outgoingReceipt(r, 'gateway_to_app', actual.messageId)
  const delivered = []
  await assert.rejects(adapter.receiveClientReceipt(r, { ...appPacket, sequence: '2' },
    value => delivered.push(value)), failure('body_mismatch'))
  assert.equal(adapter.incomingCursor(r, 'gateway_to_app'), '0')
  assert.equal(delivered.length, 0)
  assert.equal((await adapter.receiveClientReceipt(r, appPacket,
    value => delivered.push(value))).settled.length, 1)
  assert.deepEqual(delivered, [receiptBody])
  assert.equal(calls, 1)
})

fixture(async function native_unknown_outcome_after_possible_effect_is_permanently_processing_even_after_reopen({ dbFile, open }) {
  let calls = 0
  const adapter = open(async request => {
    calls++
    throw new Error('native page may have mutated history before ACK vanished: ' + request.viewId)
  })
  const r = route()
  const { backend } = await staged(adapter, r, 'lost-ack', command())
  await assert.rejects(adapter.receiveBackendPage(r, backend), /native page may have mutated/)
  assert.equal(calls, 1)
  assert.equal(adapter.incomingReceipt(r, 'gateway_to_backend', backend.messageId).state, 'processing')
  adapter.close()
  const reopened = openViewCommandTransport({ dbFile, viewPage: async () => {
    calls++
    throw new Error('FORBIDDEN Native re-execution')
  } })
  try {
    const result = await reopened.receiveBackendPage(r, backend)
    assert.equal(result.unresolved.state, 'processing')
    assert.equal(result.settled.length, 0)
    assert.equal(calls, 1)
    assert.equal(reopened.outgoingReceipt(r, 'backend_to_gateway',
      'view-receipt:' + backend.messageId), null)
    assert.throws(() => reopened.publishVerifiedPageReceipt(r, backend.messageId),
      failure('missing_backend_proof'))
  } finally { reopened.close() }
})

fixture(async function applied_native_callback_with_lost_response_only_recovers_readonly_journal_receipt({ dbFile, open }) {
  let calls = 0
  const adapter = open(async request => {
    calls++
    return { status: 'applied', viewId: request.viewId,
      pageRequestId: request.pageRequestId, direction: request.direction }
  })
  const r = route('phone-a')
  const { backend } = await staged(adapter, r, 'first', command(7, 'newer'))
  await adapter.receiveBackendPage(r, backend)
  adapter.close()
  const reopened = openViewCommandTransport({ dbFile, viewPage: async () => {
    calls++
    throw new Error('Unexpected Native retry')
  } })
  try {
    assert.equal((await reopened.receiveBackendPage(r, backend)).settled.length, 0)
    assert.equal(calls, 1)
    const receipt = reopened.publishVerifiedPageReceipt(r, backend.messageId)
    assert.equal(receipt.body.pageRequestId, 7)
    assert.equal(receipt.body.direction, 'newer')
    assert.equal((await reopened.receiveBackendReceipt(r, receipt)).settled[0].state, 'applied')
    const output = reopened.outgoingReceipt(r, 'gateway_to_app', receipt.messageId)
    const delivered = []
    await reopened.receiveClientReceipt(r, output, value => delivered.push(value))
    assert.deepEqual(delivered, [receipt.body])
    assert.equal(calls, 1)
  } finally { reopened.close() }
})

fixture(async function invalid_server_callback_receipt_leaves_processing_without_fake_ack_or_render({ open }) {
  const adapter = open(async request => ({
    status: 'applied', viewId: request.viewId, pageRequestId: request.pageRequestId + 1,
    direction: request.direction,
  }))
  const r = route()
  const { backend } = await staged(adapter, r, 'wrong-native', command())
  await assert.rejects(adapter.receiveBackendPage(r, backend), failure('backend_proof_mismatch'))
  assert.equal(adapter.incomingReceipt(r, 'gateway_to_backend', backend.messageId).state, 'processing')
  assert.equal(adapter.replayOutgoing(r, 'backend_to_gateway', '0').events.length, 0)
  assert.equal(adapter.replayOutgoing(r, 'gateway_to_app', '0').events.length, 0)
})

fixture(async function concurrent_128_distinct_device_routes_keep_independent_four_hop_cursors_and_receipts({ open }) {
  const requests = []
  const seen = []
  const adapter = open(async req => {
    seen.push(req)
    return { status: 'applied', viewId: req.viewId,
      pageRequestId: req.pageRequestId, direction: req.direction }
  })
  for (let i = 0; i < 128; i++) {
    const r = route('device-' + String(i))
    const packet = adapter.publishClientPage(r, 'page-' + i,
      command(i + 1, i % 2 ? 'older' : 'newer', 'view-' + i))
    requests.push({ r, packet })
  }
  assert.equal(requests.length, 128)
  const forwarded = await Promise.all(requests.map(async ({ r, packet }) => {
    const progress = await adapter.receiveClientPage(r, packet)
    assert.equal(progress.settled.length, 1)
    const backendRequest = JSON.parse(progress.settled[0].resultJson).requestId
    const backend = adapter.outgoingReceipt(r, 'gateway_to_backend', backendRequest)
    assert.equal(backend.sequence, '1')
    return { r, backend }
  }))
  const applied = await Promise.all(forwarded.map(async ({ r, backend }) => {
    const progress = await adapter.receiveBackendPage(r, backend)
    assert.equal(progress.settled[0].state, 'applied')
    return { r, ack: adapter.publishVerifiedPageReceipt(r, backend.messageId) }
  }))
  assert.equal(seen.length, 128)
  const outbound = await Promise.all(applied.map(async ({ r, ack }) => {
    const progress = await adapter.receiveBackendReceipt(r, ack)
    assert.equal(progress.settled[0].state, 'applied')
    return { r, packet: adapter.outgoingReceipt(r, 'gateway_to_app', ack.messageId) }
  }))
  await Promise.all(outbound.map(async ({ r, packet }) => {
    const result = await adapter.receiveClientReceipt(r, packet, value => {
      assert.equal(value.clientId, r.clientId)
      assert.equal(value.type, 'view_page_receipt')
    })
    assert.equal(result.settled[0].state, 'applied')
    assert.equal(adapter.incomingCursor(r, 'gateway_to_app'), '1')
    assert.equal(adapter.acknowledge(r, 'gateway_to_app', r.clientId, '1'), '1')
    assert.equal(adapter.acknowledged(r, 'gateway_to_app', r.clientId), '1')
  }))
  const stranger = route('not-authorized')
  assert.equal(adapter.replayOutgoing(stranger, 'gateway_to_app', '0').events.length, 0)
  assert.equal(adapter.incomingCursor(stranger, 'gateway_to_backend'), '0')
})
