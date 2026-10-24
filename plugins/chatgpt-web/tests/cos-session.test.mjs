import assert from "node:assert/strict";
import { test } from "node:test";
import { waitForCosDelivery } from "../src/cos-session.mjs";

const receipt = "81f0e6ee-5202-4be6-80aa-f5cf228198bc";
const delivered = "2026-10-20-c0def00d";

test("COS session resolver uses only confirmed delivery, never queued session ID", async () => {
  let calls = 0;
  const cos = { async transportStatus(args) {
    assert.equal(args.inputId, receipt);
    calls++;
    return { deliveryReady: true, input: calls === 1
      ? { state: "queued", delivery: "pending", sessionId: receipt, deliveredSessionId: null }
      : { state: "sent", delivery: "sent", sessionId: receipt, deliveredSessionId: delivered } };
  } };
  const id = await waitForCosDelivery(receipt, { cos, sleep: async () => {}, pollMs: 0 });
  assert.equal(id, delivered);
  assert.equal(calls, 2);
});

test("COS session resolver fails closed on delivery failure or ambiguous receipts", async () => {
  const fake = input => ({ transportStatus: async () => ({ deliveryReady: true, input }) });
  await assert.rejects(() => waitForCosDelivery("not-uuid", { cos: fake({}) }), /Invalid/);
  await assert.rejects(() => waitForCosDelivery(receipt, { cos: fake({ state: "failed" }) }), /delivery failed/);
  await assert.rejects(() => waitForCosDelivery(receipt, { cos: fake({ state: "sent", delivery: "sent",
    sessionId: receipt, deliveredSessionId: null }) }), /without a valid/);
  const cancel = new AbortController();
  cancel.abort();
  await assert.rejects(() => waitForCosDelivery(receipt, { cos: fake({ state: "queued" }),
    signal: cancel.signal }), /cancelled/);
});
