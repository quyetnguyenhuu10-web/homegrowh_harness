import assert from "node:assert/strict"
import { test } from "node:test"
import { createInterventionQueue } from "../../package/chat-client/src/intervention.public.ts"
import { commitInterventionProof } from "../src/backend/intervention_proof.ts"

const OWNER = "conv-1"
const SEND = "native-send-1"
const DRAFT = "draft-1"
// Gateway-generated gateway_to_backend message ID, distinct from HTTP client ID.
const NATIVE_CONFIRM_ID = "request:" + "a".repeat(64)
const PROOF = { conversationId: OWNER, sendId: SEND, inputId: DRAFT, turnId: 709n }
const expected = { conversationId: OWNER, sendId: SEND, modelId: "test-model",
  provider: "test-provider" }

function fixture() {
  const snapshots = []
  const queue = createInterventionQueue((owner, drafts) => {
    snapshots.push({ owner, drafts })
  })
  const queued = queue.add({ id: DRAFT, conversationId: OWNER,
    text: "Original confidential prompt" }, OWNER, SEND)
  const renders = []
  const followers = []
  const confirmations = []
  let next = 0n
  const io = {
    async render(conversationId, row) { renders.push({ conversationId, row }) },
    follow(event) { followers.push(event) },
    persistenceError(error) { throw error },
    nextSequence() { return ++next },
    confirmed(draft, inclusion) {
      // Same exact Host emission expression as canonical host.send.
      confirmations.push({ type: "draft_confirmed", conversationId: OWNER, draft,
        ...(inclusion === undefined ? {} : { inclusion }) })
    },
  }
  return { queue, queued, snapshots, renders, followers, confirmations, io }
}

test("native proof is emitted only after on_user_message_request_accepted, not HTTP ACK", async () => {
  const state = fixture()
  const first = state.queue.beginConfirm(OWNER, DRAFT, SEND, NATIVE_CONFIRM_ID)
  assert.equal(first.alreadySubmitting, false)
  assert.equal(first.draft.status, "submitting")
  const ack = { accepted: true, draftId: DRAFT, confirmRequestId: NATIVE_CONFIRM_ID }
  assert.deepEqual(ack, { accepted: true, draftId: DRAFT, confirmRequestId: NATIVE_CONFIRM_ID })
  assert.deepEqual(state.renders, [])
  assert.deepEqual(state.followers, [])
  assert.deepEqual(state.confirmations, [])
  assert.equal(state.queue.beginConfirm(OWNER, DRAFT, SEND, NATIVE_CONFIRM_ID).alreadySubmitting, true)
  assert.throws(() => state.queue.beginConfirm(OWNER, DRAFT, SEND, "different-backend-request-id"),
    error => error.type === "identity_mismatch")
  assert.equal(state.queue.list(OWNER)[0].status, "submitting")
  assert.deepEqual(Object.keys(state.queue.list(OWNER)[0]).sort(),
    ["type", "id", "conversationId", "text", "status"].sort(),
    "Request identity must not leak into legacy draft_queue snapshots")

  await commitInterventionProof(state.queue, PROOF, expected, state.io)
  assert.equal(state.renders.length, 1)
  assert.equal(state.followers.length, 1)
  assert.equal(state.confirmations.length, 1)
  assert.deepEqual(state.confirmations[0], {
    type: "draft_confirmed", conversationId: OWNER,
    draft: { id: DRAFT, conversationId: OWNER, text: state.queued.text },
    inclusion: { confirmRequestId: NATIVE_CONFIRM_ID, sendId: SEND, nativeTurnId: "709" },
  })
  assert.deepEqual(state.followers[0].data,
    { content: state.queued.text, input_id: DRAFT, model_id: expected.modelId,
      provider: expected.provider, native_turn_id: "709" })
  assert.deepEqual(state.queue.list(OWNER), [])
  await commitInterventionProof(state.queue, PROOF, expected, state.io)
  assert.equal(state.renders.length, 1, "Native replay does not duplicate the message row")
  assert.equal(state.confirmations.length, 1, "Native replay never duplicates evidence")
})

test("legacy no-ID native confirmation preserves exact old three-field event", async () => {
  const state = fixture()
  const first = state.queue.beginConfirm(OWNER, DRAFT, SEND)
  assert.equal(first.alreadySubmitting, false)
  assert.equal(state.queue.beginConfirm(OWNER, DRAFT, SEND).alreadySubmitting, true)
  await commitInterventionProof(state.queue, PROOF, expected, state.io)
  assert.deepEqual(state.confirmations, [{
    type: "draft_confirmed", conversationId: OWNER,
    draft: { id: DRAFT, conversationId: OWNER, text: state.queued.text },
  }])
  assert.equal(Object.hasOwn(state.confirmations[0], "inclusion"), false)
  assert.equal(state.followers.length, 1)
})

test("changed ID and legacy-to-managed transition fail before another native enqueue", () => {
  let calls = 0
  const state = fixture()
  function pretendEnqueue(id) {
    const claim = state.queue.beginConfirm(OWNER, DRAFT, SEND, id)
    if (!claim.alreadySubmitting) calls++
    return { accepted: true, draftId: claim.draft.id,
      ...(id === undefined ? {} : { confirmRequestId: id }) }
  }
  assert.deepEqual(pretendEnqueue("request-A"),
    { accepted: true, draftId: DRAFT, confirmRequestId: "request-A" })
  assert.deepEqual(pretendEnqueue("request-A"),
    { accepted: true, draftId: DRAFT, confirmRequestId: "request-A" })
  assert.equal(calls, 1)
  for (const id of ["request-B", undefined])
    assert.throws(() => pretendEnqueue(id), error => error.type === "identity_mismatch")
  assert.equal(calls, 1)
  const legacy = fixture()
  legacy.queue.beginConfirm(OWNER, DRAFT, SEND)
  assert.throws(() => legacy.queue.beginConfirm(OWNER, DRAFT, SEND, "new-managed-ID"),
    error => error.type === "identity_mismatch")
  assert.equal(legacy.queue.list(OWNER)[0].status, "submitting")
})

test("authoritative native rejection retains original ID fence and no ghost proof", async () => {
  const state = fixture()
  state.queue.beginConfirm(OWNER, DRAFT, SEND, "original-confirm")
  state.queue.confirmFailed(OWNER, DRAFT, SEND)
  assert.equal(state.queue.list(OWNER)[0].status, "queued")
  assert.throws(() => state.queue.beginConfirm(OWNER, DRAFT, SEND, "changed-confirm"),
    error => error.type === "identity_mismatch")
  await assert.rejects(commitInterventionProof(state.queue, PROOF, expected, state.io),
    error => error.type === "protocol_error")
  assert.deepEqual(state.confirmations, [])
  assert.deepEqual(state.renders, [])
  // Definitive native rejection does not reset immutable original identity.
  assert.equal(state.queue.beginConfirm(OWNER, DRAFT, SEND, "original-confirm").alreadySubmitting, false)
})

test("wrong native owner and callback failure cannot emit inclusion evidence", async () => {
  const state = fixture()
  state.queue.beginConfirm(OWNER, DRAFT, SEND, "outer")
  for (const forged of [{ ...PROOF, conversationId: "foreign" },
    { ...PROOF, sendId: "foreign-send" }, { ...PROOF, inputId: "foreign-id" }])
    await assert.rejects(commitInterventionProof(state.queue, forged, expected, state.io),
      error => error.type === "protocol_error" || error.type === "state_error")
  assert.deepEqual(state.confirmations, [])
  assert.deepEqual(state.followers, [])
  await assert.rejects(commitInterventionProof(state.queue, PROOF, expected, {
    ...state.io, async render() { throw Error("Native row ownership failed") },
  }), /Native row ownership failed/)
  assert.deepEqual(state.confirmations, [])
  assert.equal(state.queue.list(OWNER)[0].status, "submitting")
})

test("native confirmation ID validation rejects controls, broken UTF-16 and UTF-8 overflow", () => {
  const badIds = ["", "a".repeat(257), "é".repeat(129), "🌍".repeat(65),
    "a\0b", "a\tb", "\n", "\u007f", "\u0080", "\u009f", "\ud800", "\udc00",
    "x\ud800y", "x\udc00y"]
  for (const id of badIds) {
    const state = fixture()
    assert.throws(() => state.queue.beginConfirm(OWNER, DRAFT, SEND, id),
      error => error.type === "validation_error")
    assert.equal(state.queue.list(OWNER)[0].status, "queued")
    assert.deepEqual(state.confirmations, [])
  }
  const valid = fixture()
  assert.equal(valid.queue.beginConfirm(OWNER, DRAFT, SEND, "🌍".repeat(64)).alreadySubmitting, false)
})

test("stress: 128 Draft IDs preserve one canonical native proof per distinct ID", async () => {
  const state = fixture()
  const total = 128
  const proofs = [{ ...PROOF }]
  state.queue.beginConfirm(OWNER, DRAFT, SEND, "req-0")
  for (let index = 1; index < total; index++) {
    const id = "batch-draft-" + index
    state.queue.add({ id, conversationId: OWNER, text: "Input " + index }, OWNER, SEND)
    state.queue.beginConfirm(OWNER, id, SEND, "req-" + index)
    proofs.push({ ...PROOF, inputId: id, turnId: BigInt(709 + index) })
  }
  assert.equal(state.queue.list(OWNER).length, 128)
  for (let index = 0; index < total; index++) {
    await commitInterventionProof(state.queue, proofs[index], expected, state.io)
    await commitInterventionProof(state.queue, proofs[index], expected, state.io)
  }
  assert.equal(state.renders.length, 128)
  assert.equal(state.confirmations.length, 128)
  assert.equal(state.followers.length, 128)
  assert.equal(state.queue.list(OWNER).length, 0)
  assert.equal(new Set(state.confirmations.map(v => v.inclusion.confirmRequestId)).size, 128)
})
