import assert from "node:assert/strict"
import { test } from "node:test"
import { createSessionEventForwarder } from "../src/backend/session_event_forwarder.shared_leaf.ts"

function inboxAtCursor(initialCursor = 83) {
  let acknowledged = initialCursor
  let lastRead = initialCursor
  const frames = []
  const listeners = new Set()
  const acknowledgements = []
  return {
    acknowledgements,
    get acknowledged() { return acknowledged },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    push(conversationId, terminalId) {
      frames.push({ conversationId, terminalId, kind: "output", bytesBase64: "YQ==" })
      for (const listener of listeners) listener(conversationId)
    },
    async readBatch() {
      lastRead = acknowledged + frames.length
      return { streamId: "same-terminal-inbox", after: acknowledged,
        through: lastRead, frames: [...frames] }
    },
    async ack(conversationId, cursor) {
      if (!Number.isSafeInteger(cursor) || cursor < acknowledged || cursor > lastRead)
        throw { source: "desktop_terminal_inbox", operation: "ack", type: "state_error",
          message: "ACK must cover an observed cursor of this conversation",
          data: [{ cursor }], causes: [] }
      frames.splice(0, cursor - acknowledged)
      acknowledged = cursor
      acknowledgements.push(cursor)
    },
  }
}

async function eventually(predicate) {
  for (let tries = 0; tries < 200; tries++) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.fail("Terminal dispatch failed to progress")
}

test("concurrent terminal notifications preserve original worker ACK cursor 84 before 85", async () => {
  const inbox = inboxAtCursor(83)
  const calls = [], failures = []
  let releaseFirst
  const firstRPC = new Promise(resolve => { releaseFirst = resolve })
  const forwarder = createSessionEventForwarder({
    presentation: { async call(operation, args) {
      assert.equal(operation, "presentation.terminal")
      calls.push(args.batch)
      if (calls.length === 1) await firstRPC
      return true
    } },
    publish() {}, report(cause) { failures.push(cause) },
  })
  const disconnect = forwarder.connectTerminal(inbox)
  try {
    // First batch is already observed, but its Workspace RPC is still active.
    inbox.push("conv-a", "term-a")
    await eventually(() => calls.length === 1)
    assert.equal(calls[0].after, 83)
    assert.equal(calls[0].through, 84)

    // A second notification must not race the first RPC and ACK 85 first.
    inbox.push("conv-a", "term-a")
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(calls.length, 1, "Same-conversation terminal RPCs must be serialized")

    releaseFirst()
    await eventually(() => inbox.acknowledged === 85)
    assert.equal(calls.length, 2)
    assert.deepEqual([calls[1].after, calls[1].through], [84, 85])
    assert.deepEqual(inbox.acknowledgements, [84, 85])
    assert.deepEqual(failures, [])
  } finally {
    releaseFirst()
    disconnect()
  }
})

test("failed terminal projection leaves frames unacknowledged for the next serialized dispatch", async () => {
  const inbox = inboxAtCursor(83)
  const failures = []
  let attempt = 0
  const forwarder = createSessionEventForwarder({
    presentation: { async call(operation) {
      assert.equal(operation, "presentation.terminal")
      if (++attempt === 1) throw new Error("Workspace projection temporarily unavailable")
      return true
    } },
    publish() {}, report(cause) { failures.push(cause) },
  })
  const disconnect = forwarder.connectTerminal(inbox)
  try {
    inbox.push("conv-a", "term-a")
    await eventually(() => failures.length === 1)
    assert.equal(inbox.acknowledged, 83, "Failed RPC must not ACK unprocessed frames")
    inbox.push("conv-a", "term-a")
    await eventually(() => inbox.acknowledged === 85)
    assert.equal(attempt, 2)
    assert.deepEqual(inbox.acknowledgements, [84, 85])
  } finally { disconnect() }
})
