import { steroidsControl } from "./steroids-control.mjs";

const COS_SESSION_ID = /^[0-9a-z-]{8,64}$/;
const INPUT_ID = /^[0-9a-f]{8}-[0-9a-f-]{27,}$/;

/** Resolve COS's confirmed delivered session, never the pre-delivery queue ID. */
export async function waitForCosDelivery(inputId, { cos = steroidsControl,
  pollMs = 1500, signal,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  if (typeof inputId !== "string" || !INPUT_ID.test(inputId)) throw new Error("Invalid COS input receipt ID");
  for (;;) {
    if (signal?.aborted) throw new Error("COS delivery was cancelled");
    const status = await cos.transportStatus({ inputId });
    if (!status.deliveryReady) throw new Error(`COS browser transport is not ready: ${status.blockingReason}`);
    const input = status.input;
    if (!input) {
      if (status.inputMayBeOutsidePage) throw new Error("COS input receipt fell outside bounded queue");
      throw new Error("COS input receipt was not found");
    }
    if (input.state === "failed" || input.state === "cancelled") {
      throw new Error(`COS input delivery failed: ${input.state}`);
    }
    if (input.state === "sent" && input.delivery === "sent") {
      if (typeof input.deliveredSessionId !== "string" || !COS_SESSION_ID.test(input.deliveredSessionId)) {
        throw new Error("COS confirmed delivery without a valid target session ID");
      }
      return input.deliveredSessionId;
    }
    await sleep(pollMs);
  }
}
