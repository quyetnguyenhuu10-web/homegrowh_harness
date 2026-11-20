import { test } from "node:test"
import assert from "node:assert/strict"
import { createTerminalDeltaInbox } from "../dist/terminal_delta.public.js"

function fakeHub() {
  const frames = []
  let wake = null
  let closed = false
  let address = null
  return {
    endpoint: "test-shared-message-hub",
    async register(value) {
      assert.equal(address, null)
      address = value
      return "handle"
    },
    async receive(handle) {
      assert.equal(handle, "handle")
      while (!frames.length) { if (closed) break; await new Promise(resolve => { wake = resolve }) }
      if (closed) throw Error("Hub closed")
      return frames.shift()
    },
    close() { closed = true; wake?.() },
    send(value) {
      assert.ok(address)
      frames.push({ kind: "data", payload: new TextEncoder().encode(JSON.stringify(value)) })
      wake?.()
      wake = null
    },
  }
}

async function eventually(read, count) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = await read()
    if (value.length === count) return value
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error(`Expected ${count} terminal frames`)
}

test("one Message Hub address dispatches many conversations to deterministic worker-owned buffers", async () => {
  const hub = fakeHub()
  const receiver = createTerminalDeltaInbox(hub, { workerCount: 4, address: "desktop.terminal.delta" })
  try {
    await receiver.start()
    assert.equal(receiver.address, "desktop.terminal.delta")
    assert.equal(receiver.workerCount, 4)

    const ids = Array.from({ length: 25 }, (_, i) => `conv${i}`)
    assert.equal(new Set(ids.map(receiver.workerFor)).size, 4)
    const loads = [0, 0, 0, 0]
    for (const id of ids) loads[receiver.workerFor(id)]++
    assert.deepEqual(loads, [7, 6, 6, 6])
    for (let index = 0; index < ids.length; index++) {
      const conversationId = ids[index]
      assert.equal(receiver.workerFor(conversationId), receiver.workerFor(conversationId))
      hub.send({ conversationId, terminalId: "term-aaaa", commandId: 1,
        kind: "output", bytesBase64: Buffer.from(String(index)).toString("base64") })
      hub.send({ conversationId, terminalId: "term-aaaa", commandId: 1,
        kind: "completed", bytesBase64: "" })
    }
    for (let index = 0; index < ids.length; index++) {
      const frames = await eventually(() => receiver.peek(ids[index]), 2)
      assert.deepEqual(frames.map(item => item.kind), ["output", "completed"])
      assert.deepEqual(frames.map(item => item.conversationId), [ids[index], ids[index]])
      assert.equal(Buffer.from(frames[0].bytesBase64, "base64").toString(), String(index))
    }
    assert.equal((await receiver.drain(ids[0])).length, 2)
    assert.equal((await receiver.peek(ids[0])).length, 2, "reading does not acknowledge processing")
    const batch = await receiver.readBatch(ids[0])
    await assert.rejects(receiver.ack(ids[0], batch.through + 1), e => e.type === "state_error")
    await receiver.ack(ids[0], batch.through)
    assert.deepEqual(await receiver.peek(ids[0]), [])
    assert.equal((await receiver.peek(ids[1])).length, 2)
  } finally { await receiver.close() }
})

test("failed dispatch reads survive explicit reconnect, preserving per-owner cursor order", async () => {
  const first = fakeHub(), next = fakeHub()
  const receiver = createTerminalDeltaInbox(first, { workerCount: 2 })
  try {
    await receiver.start()
    first.send({ conversationId: "conv-a", terminalId: "term-a", commandId: 1, kind: "output", bytesBase64: "QQ==" })
    await eventually(() => receiver.peek("conv-a"), 1)
    const batch = await receiver.readBatch("conv-a")
    assert.equal(batch.after, 0)
    assert.equal(batch.through, 1)
    // A failed consumer does not ACK; replacing the transport must not lose it.
    await receiver.reconnect(next)
    next.send({ conversationId: "conv-a", terminalId: "term-a", commandId: 1, kind: "completed", bytesBase64: "" })
    await eventually(() => receiver.peek("conv-a"), 2)
    const resumed = await receiver.readBatch("conv-a")
    assert.equal(resumed.streamId, batch.streamId)
    assert.deepEqual(resumed.frames.map(f => f.kind), ["output", "completed"])
    await receiver.ack("conv-a", resumed.through)
    assert.equal((await receiver.readBatch("conv-a")).after, 2)
    assert.deepEqual(await receiver.peek("conv-a"), [])
  } finally { await receiver.close() }
})
