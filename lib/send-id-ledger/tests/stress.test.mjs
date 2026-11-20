import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { openSendIdLedger } from "../dist/ledger.public.js"

const total = 1250
function input(i) {
  const sendId = "send-" + i
  const conversationId = "conversation-" + (i % 23)
  return {
    backendId: "backend-main",
    userId: "user-main",
    clientId: "device-" + (i % 7),
    conversationId,
    requestId: "request-" + i,
    sendId,
    sendInput: {
      type: "send", id: sendId, conversationId,
      text: "A significant original prompt " + i + " 🙂 " + "x".repeat(i % 72),
      items: { model_id: i % 2 ? "gpt-6" : "gemini-flash", access: "standard" },
    },
  }
}

test("1250 FULL-sync irreversible Send-ID claims survive reopen with stable fingerprints", {
  timeout: 90_000,
}, () => {
  const dir = mkdtempSync(join(tmpdir(), "hh-send-stress-"))
  const file = join(dir, "claims.sqlite")
  let primary = openSendIdLedger(file)
  const second = openSendIdLedger(file)
  try {
    const fingerprints = new Map()
    for (let i = 0; i < total; i++) {
      const ledger = i % 2 ? primary : second
      const result = ledger.claim(input(i))
      assert.equal(result.status, "claimed")
      fingerprints.set(i, result.fingerprint)
      if (i % 100 === 0) {
        const twice = ledger.claim(input(i))
        assert.equal(twice.status, "existing")
        assert.equal(twice.fingerprint, result.fingerprint)
      }
    }
    assert.equal(fingerprints.size, total)
    second.close()
    primary.close()
    primary = openSendIdLedger(file)
    for (let i = 0; i < total; i++) {
      const receipt = primary.lookup({ backendId: "backend-main", sendId: "send-" + i })
      assert.equal(receipt.fingerprint, fingerprints.get(i))
      assert.equal(receipt.requestId, "request-" + i)
      if (i % 53 === 0) assert.equal(primary.claim(input(i)).status, "existing")
    }
    assert.throws(() => primary.claim({ ...input(200), requestId: "different-request" }),
    error => error.type === "duplicate_identity")
  } finally {
    primary.close()
    second.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 })
  }
})
