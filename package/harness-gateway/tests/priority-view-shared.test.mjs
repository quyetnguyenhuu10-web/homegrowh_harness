import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openGatewayTransport } from '../dist/gateway.public.js'
import { openViewCommandTransport } from '../dist/view_command.public.js'
import { openPriorityGatewayRuntime } from '../dist/priority_runtime.public.js'

const route = (clientId = 'phone-a') => ({ userId: 'user', clientId,
  conversationId: 'conversation', backendId: 'backend', streamEpoch: 'epoch' })
const page = (r, pageRequestId = 1) => ({ method: 'view_page',
  conversationId: r.conversationId, viewId: 'view-' + r.clientId,
  pageRequestId, direction: 'older' })
const stop = r => ({ method: 'cancel', conversationId: r.conversationId })
const draft = r => ({ method: 'edit_draft', conversationId: r.conversationId,
  draftId: 'draft-1', text: 'Update draft' })
const pause = r => ({ method: 'pause', conversationId: r.conversationId, sendId: 'send-1' })
const ranked = (r, priorityLane) => ({ ...r, priorityLane })

async function fixture(name, run, customize = {}) {
  await test(name, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'hh-view-shared-priority-'))
    const sessionDb = join(directory, 'session.sqlite')
    const viewDb = join(directory, 'view.sqlite')
    const calls = []
    const viewReceipts = []
    const sessionEvents = []
    const backend = {
      async cancel() { calls.push('stop'); return { accepted: true, sendId: 'send-1' } },
      async pause(input) { calls.push('pause'); return { accepted: true, sendId: input.sendId } },
      async editDraft(input) { calls.push('draft'); return { status: 'applied', text: input.text } },
    }
    const viewPage = customize.viewPage ?? (async input => {
      calls.push('view:' + input.clientId)
      return { status: 'applied', viewId: input.viewId,
        pageRequestId: input.pageRequestId, direction: input.direction }
    })
    let gateway
    try {
      const transport = openGatewayTransport({ dbFile: sessionDb, backend })
      const viewTransport = openViewCommandTransport({ dbFile: viewDb, viewPage })
      gateway = openPriorityGatewayRuntime({ transport, viewTransport,
        ...(customize.scheduler ? { scheduler: customize.scheduler } : {}),
        applyClientEvent: (owner, event) => sessionEvents.push({ owner, event }),
        applyClientViewReceipt: (owner, receipt) => viewReceipts.push({ owner, receipt }),
      })
      await run({ gateway, transport, viewTransport, backend, calls, viewReceipts,
        sessionEvents, sessionDb, viewDb })
    } finally {
      if (gateway) {
        try { gateway.close() }
        catch (error) { assert.equal(error?.type, 'pending_handoff') }
      }
      rmSync(directory, { recursive: true, force: true })
    }
  })
}
async function dispatch(gateway, direction, priority) {
  const result = await gateway.dispatchOne(direction)
  assert.ok(result, 'Expected ' + direction)
  if (priority) assert.equal(result.claim.priority, priority)
  return result
}
async function drain(gateway, direction) {
  const output = []
  for (;;) {
    const receipt = await gateway.dispatchOne(direction)
    if (!receipt) break
    output.push(receipt)
    assert.ok(output.length < 50, 'bounded priority drain')
  }
  return output
}

await fixture('one shared arbiter schedules View P3 after Session P0/P1/P2 on request hops',
  async ({ gateway, calls, viewReceipts, sessionEvents }) => {
    const r = route()
    const viewRef = gateway.submitClientViewPage(r, 'view-1', page(r))
    assert.equal(viewRef.priority, 'P3')
    gateway.submitClientCommand(r, 'pause-1', pause(r))
    gateway.submitClientCommand(r, 'draft-1', draft(r))
    gateway.submitClientCommand(r, 'stop-1', stop(r))
    assert.deepEqual((await drain(gateway, 'app_to_gateway')).map(item => item.claim.priority),
      ['P0', 'P1', 'P2', 'P3'])
    assert.deepEqual((await drain(gateway, 'gateway_to_backend')).map(item => item.claim.priority),
      ['P0', 'P1', 'P2', 'P3'])
    assert.deepEqual(calls, ['stop', 'draft', 'pause', 'view:phone-a'])
    assert.equal(gateway.viewIncomingCursor(r, 'gateway_to_backend'), '1')
    assert.equal(gateway.incomingCursor(ranked(r, 'start'), 'gateway_to_backend'), '0')
    await dispatch(gateway, 'backend_to_gateway', 'P3')
    await dispatch(gateway, 'gateway_to_app', 'P3')
    assert.equal(viewReceipts.length, 1)
    assert.deepEqual(viewReceipts[0].receipt, {
      type: 'view_page_receipt', requestId: viewReceipts[0].receipt.requestId,
      clientId: r.clientId, conversationId: r.conversationId,
      viewId: 'view-phone-a', pageRequestId: 1, direction: 'older',
    })
    assert.equal(sessionEvents.length, 0, 'Transport View receipt is never a render or Session event')
    assert.equal(gateway.stats().queued, 0)
  })

let releaseBlockedPage
await fixture('Stop P0 overtakes blocked Native View P3 and also outranks return receipts on both hops',
  async ({ gateway, calls, viewReceipts, sessionEvents }) => {
    const r = route()
    gateway.submitClientViewPage(r, 'view-blocked', page(r))
    await dispatch(gateway, 'app_to_gateway', 'P3')
    const blocked = gateway.dispatchOne('gateway_to_backend')
    for (let i = 0; i < 20; i++) {
      if (releaseBlockedPage) break
      await Promise.resolve()
    }
    assert.equal(typeof releaseBlockedPage, 'function', 'Native View P3 reached callback')
    gateway.submitClientCommand(r, 'urgent-stop', stop(r))
    await dispatch(gateway, 'app_to_gateway', 'P0')
    await dispatch(gateway, 'gateway_to_backend', 'P0')
    assert.deepEqual(calls, ['stop'])
    const backendStop = gateway.replayOutgoing(ranked(r, 'stop'), 'gateway_to_backend', '0').events[0]
    assert.ok(backendStop)
    assert.equal(gateway.publishAuthoritativeEvent(r, 'stop-finalized', {
      type: 'session_state', state: 'finalized', requestId: backendStop.messageId,
      sendId: 'send-1',
    }, [r]).priority, 'P0')
    releaseBlockedPage()
    assert.equal((await blocked).claim.priority, 'P3')
    assert.deepEqual((await drain(gateway, 'backend_to_gateway'))
      .map(item => item.claim.priority), ['P0', 'P3'])
    assert.deepEqual((await drain(gateway, 'gateway_to_app'))
      .map(item => item.claim.priority), ['P0', 'P3'])
    assert.equal(sessionEvents.length, 1)
    assert.equal(sessionEvents[0].event.state, 'finalized')
    assert.equal(viewReceipts.length, 1)
    assert.equal(viewReceipts[0].receipt.type, 'view_page_receipt')
  }, {
    viewPage(input) {
      return new Promise(resolve => {
        releaseBlockedPage = () => resolve({ status: 'applied',
          viewId: input.viewId, pageRequestId: input.pageRequestId,
          direction: input.direction })
      })
    },
  })

await fixture('per-device View scopes isolate forward IDs, journal cursors and ACKs',
  async ({ gateway, viewReceipts }) => {
    const a = route('phone-a')
    const b = route('phone-b')
    const first = gateway.submitClientViewPage(a, 'same-message', page(a))
    const second = gateway.submitClientViewPage(b, 'same-message', page(b))
    assert.notEqual(first.streamId, second.streamId)
    assert.equal(first.sequence, '1')
    assert.equal(second.sequence, '1')
    assert.deepEqual((await drain(gateway, 'app_to_gateway'))
      .map(item => item.claim.priority), ['P3', 'P3'])
    await drain(gateway, 'gateway_to_backend')
    await drain(gateway, 'backend_to_gateway')
    await drain(gateway, 'gateway_to_app')
    assert.deepEqual(viewReceipts.map(item => item.owner.clientId).sort(),
      ['phone-a', 'phone-b'])
    assert.equal(gateway.viewIncomingCursor(a, 'gateway_to_app'), '1')
    assert.equal(gateway.viewIncomingCursor(b, 'gateway_to_app'), '1')
    const duplicate = gateway.submitClientViewPage(a, 'same-message', page(a))
    assert.deepEqual(duplicate, first)
    assert.equal(await gateway.dispatchOne('app_to_gateway'), null)
    assert.throws(() => gateway.submitClientViewPage(a, 'same-message', page(a, 2)),
      error => error?.type === 'body_mismatch')
    const packetA = gateway.replayViewOutgoing(a, 'gateway_to_backend', '0').events[0]
    assert.ok(packetA)
    assert.equal(gateway.viewOutgoingReceipt(b, 'gateway_to_backend', packetA.messageId), null)
    assert.equal(gateway.acknowledgeView(a, 'gateway_to_app', a.clientId, '1'), '1')
    assert.equal(gateway.acknowledgedView(a, 'gateway_to_app', a.clientId), '1')
    assert.equal(gateway.acknowledgedView(b, 'gateway_to_app', b.clientId), '0')
    assert.throws(() => gateway.resumeAppliedViewReceipt(b, packetA.messageId),
      error => error?.type === 'missing_backend_proof')
  })

await fixture('lost Native ACK leaves processing after SQLite reopen without repeating Page',
  async ({ gateway, sessionDb, viewDb, backend }) => {
    const r = route('lost-ack-device')
    gateway.submitClientViewPage(r, 'lost-native-reply', page(r))
    await dispatch(gateway, 'app_to_gateway', 'P3')
    const packet = gateway.replayViewOutgoing(r, 'gateway_to_backend', '0').events[0]
    assert.ok(packet)
    await assert.rejects(gateway.dispatchOne('gateway_to_backend'), /lost native reply/)
    assert.equal(gateway.viewIncomingReceipt(r, 'gateway_to_backend', packet.messageId).state,
      'processing')
    assert.equal(gateway.viewIncomingCursor(r, 'gateway_to_backend'), '0')
    assert.equal(gateway.replayViewOutgoing(r, 'backend_to_gateway', '0').events.length, 0)
    assert.throws(() => gateway.close(), error => error?.type === 'pending_handoff')

    const transport = openGatewayTransport({ dbFile: sessionDb, backend })
    const view = openViewCommandTransport({ dbFile: viewDb, viewPage: async () => {
      throw new Error('Native page MUST NOT run after restart')
    } })
    const reopened = openPriorityGatewayRuntime({ transport, viewTransport: view,
      applyClientEvent() {}, applyClientViewReceipt() {},
    })
    try {
      const replayed = reopened.replayViewOutgoing(r, 'gateway_to_backend', '0').events[0]
      assert.deepEqual(replayed, packet)
      assert.equal(reopened.submitClientViewPage(r, 'lost-native-reply', page(r)).priority, 'P3')
      assert.equal(await reopened.dispatchOne('app_to_gateway'), null)
      assert.throws(() => reopened.resumeAppliedViewReceipt(r, packet.messageId),
        error => error?.type === 'missing_backend_proof')
      const outcome = await view.receiveBackendPage(ranked(r, 'start'), replayed)
      assert.equal(outcome.unresolved.state, 'processing')
      assert.equal(outcome.settled.length, 0)
      assert.equal(reopened.viewIncomingCursor(r, 'gateway_to_backend'), '0')
      assert.equal(reopened.stats().queued, 0)
    } finally { reopened.close() }
  }, { viewPage: async () => { throw new Error('lost native reply') } })

await fixture('applied Native Page can resume receipt P3 after SQLite reopen without Native replay',
  async ({ gateway, backend, sessionDb, viewDb, viewReceipts }) => {
    const r = route('recovery-device')
    gateway.submitClientViewPage(r, 'page-before-restart', page(r, 7))
    await dispatch(gateway, 'app_to_gateway', 'P3')
    const backendPacket = gateway.replayViewOutgoing(r, 'gateway_to_backend', '0').events[0]
    await dispatch(gateway, 'gateway_to_backend', 'P3')
    const eventPacket = gateway.replayViewOutgoing(r, 'backend_to_gateway', '0').events[0]
    assert.equal(eventPacket.body.type, 'view_page_receipt')
    assert.equal(gateway.viewIncomingCursor(r, 'backend_to_gateway'), '0')
    assert.throws(() => gateway.close(), error => error?.type === 'pending_handoff')

    let rerun = 0
    const transport = openGatewayTransport({ dbFile: sessionDb, backend })
    const view = openViewCommandTransport({ dbFile: viewDb, viewPage: async () => {
      rerun++
      throw Error('Native Page replay forbidden')
    } })
    const recovered = []
    const reopened = openPriorityGatewayRuntime({ transport, viewTransport: view,
      applyClientEvent() {}, applyClientViewReceipt: (owner, receipt) => {
        recovered.push({ owner, receipt })
      } })
    try {
      const reference = reopened.resumeAppliedViewReceipt(r, backendPacket.messageId)
      assert.equal(reference.priority, 'P3')
      assert.equal(reference.direction, 'backend_to_gateway')
      await dispatch(reopened, 'backend_to_gateway', 'P3')
      await dispatch(reopened, 'gateway_to_app', 'P3')
      assert.equal(recovered.length, 1)
      assert.equal(recovered[0].owner.clientId, r.clientId)
      assert.deepEqual(recovered[0].receipt, eventPacket.body)
      assert.equal(reopened.viewIncomingCursor(r, 'gateway_to_app'), '1')
      assert.equal(reopened.resumeAppliedViewReceipt(r, backendPacket.messageId), null)
      assert.equal(reopened.submitClientViewPage(r, 'page-before-restart', page(r, 7)).priority, 'P3')
      assert.equal(await reopened.dispatchOne('app_to_gateway'), null)
      assert.throws(() => reopened.submitClientViewPage(r,
        'page-before-restart', page(r, 8)), error => error?.type === 'body_mismatch')
      assert.equal(rerun, 0)
      assert.equal(viewReceipts.length, 0, 'No callback before post-crash relay')
    } finally { reopened.close() }
  })

await fixture('applied View Backend-to-Gateway hop resumes device-only delivery after restart',
  async ({ gateway, backend, sessionDb, viewDb }) => {
    const r = route('last-hop-device')
    gateway.submitClientViewPage(r, 'delayed-client-ack', page(r))
    await dispatch(gateway, 'app_to_gateway', 'P3')
    const backendPacket = gateway.replayViewOutgoing(r, 'gateway_to_backend', '0').events[0]
    await dispatch(gateway, 'gateway_to_backend', 'P3')
    await dispatch(gateway, 'backend_to_gateway', 'P3')
    const appPacket = gateway.replayViewOutgoing(r, 'gateway_to_app', '0').events[0]
    assert.ok(appPacket)
    assert.equal(gateway.viewIncomingCursor(r, 'gateway_to_app'), '0')
    assert.throws(() => gateway.close(), error => error?.type === 'pending_handoff')

    const transport = openGatewayTransport({ dbFile: sessionDb, backend })
    let nativeCalls = 0
    const view = openViewCommandTransport({ dbFile: viewDb, viewPage: async () => {
      nativeCalls++
      throw Error('Never run Native during receipt recovery')
    } })
    const delivered = []
    const reopened = openPriorityGatewayRuntime({ transport, viewTransport: view,
      applyClientEvent() {}, applyClientViewReceipt: (owner, value) => {
        delivered.push({ owner, value })
      } })
    try {
      assert.equal(reopened.resumeAppliedViewReceipt(r, backendPacket.messageId).direction,
        'gateway_to_app')
      await dispatch(reopened, 'gateway_to_app', 'P3')
      assert.deepEqual(delivered.map(({ value }) => value), [appPacket.body])
      assert.equal(reopened.viewIncomingCursor(r, 'gateway_to_app'), '1')
      assert.equal(nativeCalls, 0)
    } finally { reopened.close() }
  })

await fixture('Stop keeps reserved scheduler capacity when View P3 queue is full',
  async ({ gateway }) => {
    const a = route('phone-a')
    const b = route('phone-b')
    const c = route('phone-c')
    gateway.submitClientViewPage(a, 'queued-a', page(a))
    gateway.submitClientViewPage(b, 'queued-b', page(b))
    assert.throws(() => gateway.submitClientViewPage(c, 'denied-c', page(c)),
      error => error?.type === 'queue_full')
    assert.equal(gateway.replayViewOutgoing(c, 'app_to_gateway', '0').events.length, 0)
    assert.equal(gateway.submitClientCommand(a, 'reserved-stop', stop(a)).priority, 'P0')
    await dispatch(gateway, 'app_to_gateway', 'P0')
    assert.equal(gateway.stats().queued > 0, true)
  }, { scheduler: { maxQueued: 4, reservedControlSlots: 2, reservedStopSlots: 1 } })

let releaseDeferredPage
await fixture('verified View receipt remains deferred until shared P0/P1 backlog releases P3 capacity',
  async ({ gateway, viewReceipts }) => {
    const r = route('deferred-device')
    gateway.submitClientViewPage(r, 'view-deferred', page(r))
    await dispatch(gateway, 'app_to_gateway', 'P3')
    const blocked = gateway.dispatchOne('gateway_to_backend')
    for (let i = 0; i < 20; i++) {
      if (releaseDeferredPage) break
      await Promise.resolve()
    }
    assert.equal(typeof releaseDeferredPage, 'function')
    gateway.submitClientCommand(r, 'stop-capacity', stop(r))
    gateway.submitClientCommand(r, 'draft-capacity', draft(r))
    await dispatch(gateway, 'app_to_gateway', 'P0')
    await dispatch(gateway, 'app_to_gateway', 'P1')
    releaseDeferredPage()
    await blocked
    assert.equal(gateway.stats().deferredOutbox, 1,
      'Applied View receipt stays durably in outbox when P3 reserve is unavailable')
    assert.equal(gateway.replayViewOutgoing(r, 'backend_to_gateway', '0').events.length, 1)
    await dispatch(gateway, 'gateway_to_backend', 'P0')
    assert.equal(gateway.stats().deferredOutbox, 0,
      'Existing shared scheduler flushes the proven View receipt on capacity release')
    await dispatch(gateway, 'gateway_to_backend', 'P1')
    await dispatch(gateway, 'backend_to_gateway', 'P3')
    await dispatch(gateway, 'gateway_to_app', 'P3')
    assert.equal(viewReceipts.length, 1)
    assert.equal(viewReceipts[0].receipt.type, 'view_page_receipt')
    assert.equal(gateway.stats().queued, 0)
  }, {
    scheduler: { maxQueued: 4, reservedControlSlots: 2, reservedStopSlots: 1 },
    viewPage(input) {
      return new Promise(resolve => {
        releaseDeferredPage = () => resolve({ status: 'applied', viewId: input.viewId,
          pageRequestId: input.pageRequestId, direction: input.direction })
      })
    },
  })
