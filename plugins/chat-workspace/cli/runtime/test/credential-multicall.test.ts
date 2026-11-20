import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { resolve } from "node:path"
import { createCredentialApi } from "../src/lib/credential-api.js"
import { is_hh_error, normalize_error } from "@hh/error-contract"

const harness = resolve(import.meta.dir, "../../../../../executable/homegrowth_harness.exe")

function credential(operation: "exists" | "erase", signature: string) {
  const child = spawnSync(harness, ["--", "credential"], {
    input: JSON.stringify({ operation, signature }), encoding: "utf8", windowsHide: true, timeout: 10000,
  })
  expect(child.status).toBe(0)
  return JSON.parse(child.stdout) as { value: unknown; error: { type: string; causes: unknown[] } }
}

test("multi-call credential saves via stdin, wipes the secret buffer and can check it from another process", async () => {
  const signature = `hh/test/host-cliv2-${randomUUID()}`
  const secret = Buffer.from(`synthetic-key-${randomUUID()}`, "utf8")
  try {
    const api = await createCredentialApi({ isError: is_hh_error, normalizeError: normalize_error })
    const result = await api.set(signature, secret)
    expect(result.type).toBe("success")
    expect(secret.every((byte) => byte === 0)).toBe(true)
    const checked = credential("exists", signature)
    expect(checked.value).toBe(true)
    expect(checked.error.type).toBe("success")
  } finally {
    credential("erase", signature)
    secret.fill(0)
  }
}, 20000)
