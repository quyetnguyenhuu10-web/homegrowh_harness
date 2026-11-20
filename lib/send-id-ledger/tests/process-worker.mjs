import { openSendIdLedger } from "../dist/ledger.public.js"

const sendInput = {
  type: "send", id: process.env.HH_TEST_SEND_ID,
  conversationId: process.env.HH_TEST_CONVERSATION,
  text: process.env.HH_TEST_TEXT ?? "A durable Send claim",
  items: { model_id: "gpt-6", access: "standard" },
}
const input = {
  backendId: process.env.HH_TEST_BACKEND,
  userId: process.env.HH_TEST_USER,
  clientId: process.env.HH_TEST_CLIENT,
  conversationId: process.env.HH_TEST_CONVERSATION,
  requestId: process.env.HH_TEST_REQUEST,
  sendId: sendInput.id,
  sendInput,
}
process.on("message", message => {
  if (message !== "go") return
  let result
  let exitCode = 0
  try {
    const ledger = openSendIdLedger(process.env.HH_TEST_DB_FILE)
    result = ledger.claim(input)
    ledger.close()
  } catch (error) {
    result = { status: "rejected", type: error?.type ?? "unknown",
      operation: error?.operation ?? "unknown", detail: error?.message ?? "" }
    exitCode = 1
  }
  // In crash mode, simulate a process that commits its claim and crashes
  // before any Gateway admission, without rolling back a durable claim.
  if (process.env.HH_TEST_CRASH === "1") {
    process.send?.({ ...result, crashedAfterClaim: true }, () => process.exit(17))
  } else {
    process.send?.(result, () => process.exit(exitCode))
  }
})
process.send?.({ status: "ready" })
