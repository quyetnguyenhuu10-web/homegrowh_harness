import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { openGatewayTransport } from "../dist/gateway.public.js"
import { openPriorityGatewayRuntime } from "../dist/priority_runtime.public.js"

test("2,000 four-hop edits: durable SQLite receipts, fan-out, reopen and lost ACK", {
  timeout: 180_000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "hh-gateway-stress-"))
  const file = join(directory, "streams.sqlite")
  let applied = 0
  let displayed = 0
  const backend = {
    async editDraft(request) { applied++; return { status: "applied", text: request.text } },
    async pause() { return { accepted: true } },
    async cancel() { return { accepted: true } },
  }
  const desktop = {
    userId: "stress-user", conversationId: "stress-conversation",
    backendId: "backend-one", clientId: "desktop", streamEpoch: "epoch-1",
    priorityLane: "intervention",
  }
  const mobile = { ...desktop, clientId: "mobile" }
  let adapter
  let lastRequest
  let lastBackendPacket
  try {
    adapter = openGatewayTransport({ dbFile: file, backend, maxStaged: 1024 })
    for (let i = 1; i <= 2000; ++i) {
      const text = "revision-" + i
      const id = "edit-" + i
      const packet = adapter.publishClientCommand(desktop, id, {
        method: "edit_draft", conversationId: desktop.conversationId,
        draftId: "draft-1", text,
      })
      const accepted = await adapter.receiveClientCommand(desktop, packet)
      assert.equal(accepted.settled.length, 1)
      const requestId = JSON.parse(accepted.settled[0].resultJson).requestId
      const toBackend = adapter.outgoingReceipt(desktop, "gateway_to_backend", requestId)
      const committed = await adapter.receiveBackendCommand(desktop, toBackend)
      assert.equal(committed.settled[0].state, "applied")

      const event = adapter.publishBackendEvent(desktop, "event-" + i, {
        type: "draft_edited", requestId, draftId: "draft-1", text,
      })
      const relayed = await adapter.receiveBackendEvent(desktop, event, [desktop, mobile])
      assert.equal(relayed.settled.length, 1)
      const toDesktop = adapter.outgoingReceipt(desktop, "gateway_to_app", event.messageId)
      await adapter.receiveClientEvent(desktop, toDesktop, delivered => {
        if (delivered.type === "draft_edited") {
          displayed++
          assert.equal(delivered.text, text)
        }
      })
      lastRequest = packet
      lastBackendPacket = toBackend
      if (i === 1000) {
        assert.equal(adapter.incomingCursor(desktop, "gateway_to_app"), "1000")
        adapter.close()
        adapter = openGatewayTransport({ dbFile: file, backend, maxStaged: 1024 })
        assert.equal(adapter.incomingCursor(desktop, "gateway_to_app"), "1000")
        assert.equal(adapter.incomingCursor(mobile, "gateway_to_app"), "0")
        assert.equal(adapter.acknowledged(desktop, "gateway_to_app", "desktop"), "0")
      }
    }
    assert.equal(applied, 2000)
    assert.equal(displayed, 2000)
    for (const direction of ["app_to_gateway", "gateway_to_backend",
      "backend_to_gateway", "gateway_to_app"]) {
      assert.equal(adapter.incomingCursor(desktop, direction), "2000", direction)
    }
    assert.equal(adapter.replayOutgoing(mobile, "gateway_to_app", "1998").events.length, 2)
    assert.equal(adapter.incomingCursor(mobile, "gateway_to_app"), "0")
    assert.equal((await adapter.receiveClientCommand(desktop, lastRequest)).stage, "duplicate")
    assert.equal((await adapter.receiveBackendCommand(desktop, lastBackendPacket)).stage, "duplicate")
    assert.equal(applied, 2000)
    adapter.acknowledge(desktop, "gateway_to_app", "desktop", "2000")
    assert.equal(adapter.acknowledged(desktop, "gateway_to_app", "desktop"), "2000")
    assert.equal(adapter.acknowledged(mobile, "gateway_to_app", "mobile"), "0")
    adapter.close()
    adapter = openGatewayTransport({ dbFile: file, backend })
    assert.equal(adapter.acknowledged(desktop, "gateway_to_app", "desktop"), "2000")
    assert.equal(adapter.incomingCursor(desktop, "gateway_to_backend"), "2000")
  } finally {
    adapter?.close()
    rmSync(directory, { force: true, recursive: true })
  }
})

test("128 native Draft IDs queue and remove through strict P1 FIFO without synthetic events", {
  timeout: 90_000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "hh-draft-capacity-"))
  const file = join(directory, "gateway.sqlite")
  const route = {
    userId: "draft-user", clientId: "desktop", conversationId: "conv-1",
    backendId: "backend-draft", streamEpoch: "draft-epoch",
  }
  const trusted = { ...route, priorityLane: "intervention" }
  const calls = []
  const backend = {
    async editDraft(request) { return { status: "applied", text: request.text } },
    async pause() { return { accepted: true } },
    async cancel() { return { accepted: true } },
    async queueDraft(request) {
      calls.push(["queue", request.input.id])
      return { type: "intervention", status: "queued", ...request.input }
    },
    async removeDraft(request) {
      calls.push(["remove", request.draftId])
      return { removed: true }
    },
  }
  let transport
  let runtime
  async function pump(direction) {
    const results = []
    while (true) {
      const receipt = await runtime.dispatchOne(direction)
      if (!receipt) return results
      results.push(receipt)
      assert.equal(receipt.claim.priority, "P1")
      assert.equal(receipt.progress.settled.length, 1)
      assert.equal(receipt.progress.settled[0].state, "applied")
      assert.ok(results.length <= 128)
    }
  }
  try {
    transport = openGatewayTransport({ dbFile: file, backend, maxStaged: 1024 })
    runtime = openPriorityGatewayRuntime({ transport, applyClientEvent() {
      throw Error("No synthetic Draft client event is permitted")
    } })
    for (let index = 0; index < 128; index++) {
      const id = "draft-" + index
      const ref = runtime.submitClientCommand(route, "q-" + index, {
        method: "queue_draft", conversationId: route.conversationId,
        input: { id, conversationId: route.conversationId, text: "draft content " + index },
      })
      assert.equal(ref.priority, "P1")
    }
    assert.equal((await pump("app_to_gateway")).length, 128)
    assert.equal((await pump("gateway_to_backend")).length, 128)
    assert.deepEqual(calls.map(([action]) => action), Array(128).fill("queue"))
    assert.equal(runtime.incomingCursor(trusted, "gateway_to_backend"), "128")
    assert.equal(runtime.replayOutgoing(trusted, "backend_to_gateway", "0").events.length, 0)
    for (let index = 0; index < 128; index++) {
      const ref = runtime.submitClientCommand(route, "r-" + index, {
        method: "remove_draft", conversationId: route.conversationId,
        draftId: "draft-" + index,
      })
      assert.equal(ref.priority, "P1")
    }
    assert.equal((await pump("app_to_gateway")).length, 128)
    assert.equal((await pump("gateway_to_backend")).length, 128)
    assert.deepEqual(calls.map(([action]) => action),
      [...Array(128).fill("queue"), ...Array(128).fill("remove")])
    assert.equal(runtime.incomingCursor(trusted, "gateway_to_backend"), "256")
    const last = transport.replayOutgoing(trusted, "gateway_to_backend", "255").events[0]
    assert.equal(last.sequence, "256")
    assert.deepEqual(JSON.parse(runtime.incomingReceipt(trusted, "gateway_to_backend",
      last.messageId).resultJson), { status: "removed", removed: true, draftId: "draft-127" })
    runtime.close()
    runtime = null
    transport = openGatewayTransport({ dbFile: file, backend, maxStaged: 1024 })
    assert.equal((await transport.receiveBackendCommand(trusted, last)).stage, "duplicate")
    assert.equal(calls.length, 256)
    transport.close()
    transport = null
  } finally {
    runtime?.close()
    transport?.close()
    rmSync(directory, { recursive: true, force: true })
  }
})
