import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"
import { createSequenceReceiver, createSequenceSender } from "../dist/sequence.public.js"

const digest = body => "sha256:" + createHash("sha256").update(body).digest("hex")
const wire = id => {
  const config = { streamId: id, streamEpoch: "run-1", digest }
  return { sender: createSequenceSender(config), receiver: createSequenceReceiver(config) }
}

test("one draft edit passes four distinct hops; UI changes only after backend acceptance", async () => {
  const appToGateway = wire("app-to-gateway")
  const gatewayToBackend = wire("gateway-to-backend")
  const backendToGateway = wire("backend-to-gateway")
  const gatewayToApp = wire("gateway-to-app")
  const hopCursors = []
  let backendDraft = "OLD"
  let uiDraft = "OLD"
  let forwarded = null
  let authoritative = null
  let downstream = null

  // 1. User request reaches Gateway. Gateway queue acceptance is not edit success.
  const request = appToGateway.sender.publish("edit-id-1",
    { method: "edit_draft", draftId: "draft1", text: "NEW" })
  assert.equal(request.sequence, "1")
  appToGateway.receiver.receive(request)
  await appToGateway.receiver.drain(packet => {
    forwarded = gatewayToBackend.sender.publish(packet.messageId, packet.body)
  })
  hopCursors.push(appToGateway.receiver.cursor().lastAppliedSequence)
  assert.equal(uiDraft, "OLD")
  assert.equal(backendDraft, "OLD")
  assert.equal(forwarded.sequence, "1")

  // 2. Backend receives its own independently sequenced envelope. Its normal
  // edit_draft owner must validate/apply before publishing an authoritative event.
  gatewayToBackend.receiver.receive(forwarded)
  assert.equal(uiDraft, "OLD")
  await gatewayToBackend.receiver.drain(packet => {
    assert.equal(packet.body.method, "edit_draft")
    backendDraft = packet.body.text
    authoritative = backendToGateway.sender.publish("edit-applied-1",
      { type: "draft_edited", requestId: packet.messageId, draftId: "draft1", text: backendDraft })
  })
  hopCursors.push(gatewayToBackend.receiver.cursor().lastAppliedSequence)
  assert.equal(backendDraft, "NEW")
  assert.equal(uiDraft, "OLD")

  // 3. Gateway can only publish confirmed backend events. Simulate dropping
  // upstream event 1 while event 2 arrives: it may not publish 2 downstream.
  const event2 = backendToGateway.sender.publish("other-2",
    { type: "status", requestId: "other", text: "still running" })
  assert.equal(backendToGateway.receiver.receive(event2).status, "gap")
  await backendToGateway.receiver.drain(() => { throw Error("Must not forward gap") })
  assert.equal(gatewayToApp.sender.head(), "0")
  const missing = backendToGateway.sender.replay("0").events
  assert.deepEqual(missing, [authoritative, event2])
  assert.equal(backendToGateway.receiver.receive(missing[0]).status, "ready")
  await backendToGateway.receiver.drain(packet => {
    const forwarded = gatewayToApp.sender.publish(packet.messageId, packet.body)
    if (packet.body.type === "draft_edited") downstream = forwarded
  })
  hopCursors.push(backendToGateway.receiver.cursor().lastAppliedSequence)
  assert.equal(gatewayToApp.sender.head(), "2")
  assert.equal(uiDraft, "OLD")

  // 4. UI got event 2 before event 1: do not update until gap is resolved.
  const packet2 = gatewayToApp.sender.replay("1").events[0]
  assert.equal(gatewayToApp.receiver.receive(packet2).status, "gap")
  assert.equal((await gatewayToApp.receiver.drain(() => {})).applied, 0)
  assert.equal(uiDraft, "OLD")
  const packet1 = gatewayToApp.sender.replay("0", 1).events[0]
  assert.deepEqual(packet1, downstream)
  gatewayToApp.receiver.receive(packet1)
  await gatewayToApp.receiver.drain(packet => {
    if (packet.body.type === "draft_edited") uiDraft = packet.body.text
  })
  hopCursors.push(gatewayToApp.receiver.cursor().lastAppliedSequence)
  assert.equal(uiDraft, "NEW")
  assert.deepEqual(hopCursors, ["1", "1", "2", "2"])
  assert.equal(appToGateway.receiver.cursor().lastAppliedSequence, "1")
  assert.equal(gatewayToBackend.receiver.cursor().lastAppliedSequence, "1")
})

test("backend rejection prevents downstream edit event and UI mutation", async () => {
  const appToGateway = wire("app-to-gateway")
  const gatewayToBackend = wire("gateway-to-backend")
  const backendToGateway = wire("backend-to-gateway")
  const gatewayToApp = wire("gateway-to-app")
  let uiDraft = "ORIGINAL"
  const request = appToGateway.sender.publish("edit-rejected",
    { method: "edit_draft", draftId: "already-submitting", text: "UNAUTHORIZED CHANGE" })
  appToGateway.receiver.receive(request)
  await appToGateway.receiver.drain(packet => {
    gatewayToBackend.receiver.receive(gatewayToBackend.sender.publish(packet.messageId, packet.body))
  })
  await assert.rejects(gatewayToBackend.receiver.drain(async () => {
    throw Error("edit_draft: draft is already submitting")
  }), /already submitting/)
  assert.equal(gatewayToBackend.receiver.cursor().lastAppliedSequence, "0")
  assert.equal(backendToGateway.sender.head(), "0")
  assert.equal(gatewayToApp.sender.head(), "0")
  assert.equal(uiDraft, "ORIGINAL")
})
