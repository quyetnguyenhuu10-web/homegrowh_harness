import test from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { fileURLToPath, pathToFileURL } from "node:url"
import { parseWeeklyQuotaSummary, parseModelQuota, readAntigravityQuota } from "../src/quota.ts"
import type { createAuthManager } from "../src/auth.ts"
const buildFile = fileURLToPath(new URL("../dist/index.js", import.meta.url))
const { createGateway } = await import(pathToFileURL(buildFile).href)

const ID = "b".repeat(64)
const KEY = "quota-test-local-gateway-secret-123456789"
const modelReply = { models: {
  "gemini-3.8-flash-high": {
    displayName: "Gemini Flash",
    quotaInfo: { remainingFraction: 0.86, resetTime: "2026-11-13T12:00:00Z" },
  },
  "claude-sonnet-5-5": { displayName: "Claude Sonnet",
    quotaInfo: { resetTime: "2026-11-13T13:00:00Z" } },
  "gemini-internal": { isInternal: true, quotaInfo: { remainingFraction: 0.9 } },
} }
const weeklyReply = { groups: [
  { displayName: "Gemini Models", buckets: [
    { bucketId: "week", window: "weekly", remainingFraction: 0.75,
      resetTime: "2026-11-20T12:00:00Z" },
    { bucketId: "five", window: "5h", remainingFraction: 0.9,
      resetTime: "2026-11-13T14:00:00Z" },
  ] },
  { displayName: "Claude and GPT models", buckets: [
    { bucketId: "week", window: "weekly", remainingFraction: 0 },
  ] },
] }

test("9Router quota summaries keep weekly and session windows separate", () => {
  const result = parseWeeklyQuotaSummary(weeklyReply)
  assert.deepEqual(result.map(entry => [entry.key, entry.remainingPercent]), [
    ["gemini-weekly", 75], ["gemini-session", 90], ["claude-gpt-weekly", 0],
  ])
  assert.equal(result[0]?.resetAt, "2026-11-20T12:00:00.000Z")
  assert.deepEqual(parseWeeklyQuotaSummary({ quotaSummary: weeklyReply }), result)
  assert.deepEqual(parseWeeklyQuotaSummary(null), [])
  assert.deepEqual(parseWeeklyQuotaSummary({ groups: [{
    displayName: "Gemini Models", buckets: [
      { window: "weekly", disabled: true, remainingFraction: 0.5 },
      { window: "5h", remainingFraction: undefined },
    ],
  }] }), [])
})

test("model quotas require actual remainingFraction; omitted is not 0%", () => {
  const result = parseModelQuota(modelReply)
  assert.equal(result.length, 1)
  assert.equal(result[0]?.remainingPercent, 86)
  assert.equal(result[0]?.key, "model:gemini-3.8-flash-high")
  assert.deepEqual(parseModelQuota({ models: {
    "claude-opus-5-5": { quotaInfo: { remainingFraction: null } },
    "gemini-pro-agent": { quotaInfo: { remainingFraction: "0" } },
  } }), [])
})

function quotaMock(plan: "Pro" | "Free", summaryOk = true) {
  const calls: Array<{ url: string; options: RequestInit }> = []
  const fetchImpl = (async (input: RequestInfo | URL, options: RequestInit = {}) => {
    const url = String(input)
    calls.push({ url, options })
    assert.equal(options.method, "POST")
    assert.equal(new Headers(options.headers).get("Authorization"), "Bearer private-access-token")
    assert.equal(new Headers(options.headers).get("X-Client-Name"), "antigravity")
    if (url.endsWith(":loadCodeAssist")) return Response.json({
      cloudaicompanionProject: "project-1", currentTier: { name: plan },
      paidTier: { id: plan === "Pro" ? "g1-pro-tier" : "free-tier" },
    })
    if (url.endsWith(":fetchAvailableModels")) {
      assert.deepEqual(JSON.parse(String(options.body)), { project: "project-1" })
      return Response.json(modelReply)
    }
    if (url.endsWith(":retrieveUserQuotaSummary")) return summaryOk
      ? Response.json(weeklyReply) : Response.json({ error: "unavailable" }, { status: 503 })
    throw Error("Unknown quota request")
  }) as typeof fetch
  return { fetchImpl, calls }
}

test("paid tier exposes real model and weekly/5h quota, never OAuth token", async () => {
  const { fetchImpl, calls } = quotaMock("Pro")
  const result = await readAntigravityQuota({
    token: "private-access-token", projectId: null,
    userAgent: "antigravity/hub/2.24.0 darwin/arm64", fetchImpl,
  })
  assert.equal(result.plan, "Pro")
  assert.equal(result.entries.length, 4)
  assert.deepEqual(result.warnings, [])
  assert.equal(calls.length, 3)
  assert.equal(JSON.stringify(result).includes("private-access-token"), false)
})

test("free tier uses actual weekly quotas and does not invent short-window 0%", async () => {
  const { fetchImpl } = quotaMock("Free")
  const result = await readAntigravityQuota({
    token: "private-access-token", projectId: "project-local",
    userAgent: "antigravity/hub/2.24.0 darwin/arm64", fetchImpl,
  })
  assert.deepEqual(result.entries.map(entry => entry.category),
    ["weekly", "weekly"])
  assert.ok(!result.entries.some(entry => entry.category === "model"))
})

test("weekly HTTP failure keeps model data, with visible structured warning", async () => {
  const { fetchImpl } = quotaMock("Pro", false)
  const result = await readAntigravityQuota({
    token: "private-access-token", projectId: "project-1",
    userAgent: "antigravity/hub/2.24.0 darwin/arm64", fetchImpl,
  })
  assert.equal(result.entries.length, 1)
  assert.equal(result.warnings.length, 1)
  assert.equal(result.warnings[0]?.type, "http_error")
  assert.equal((result.warnings[0]?.data[0] as { status_code: number }).status_code, 503)
})

async function availablePort() {
  const server = createServer()
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done))
  const port = (server.address() as { port: number }).port
  await new Promise<void>(done => server.close(() => done()))
  return port
}

test("authenticated account-specific gateway quota is cached and never switches account", async () => {
  const port = await availablePort()
  const { fetchImpl, calls } = quotaMock("Pro")
  const auth = {
    load: async () => ({}),
    status: () => ({ activeAccountId: null, connected: false,
      accounts: [{ id: ID, label: "quota fixture" }] }),
    access: async (id: string) => {
      assert.equal(id, ID)
      return { accountId: ID, token: "private-access-token", projectId: "project-1" }
    },
    close: async () => {},
    beginLogin: async () => ({}),
    select: async () => ({}),
    disconnect: async () => ({}),
    remove: async () => ({}),
  }
  const gateway = createGateway({ port, apiKey: KEY,
    auth: auth as unknown as ReturnType<typeof createAuthManager>, fetchImpl })
  await gateway.start()
  const url = "http://127.0.0.1:" + port + "/v1/accounts/usage"
  const request = async (id = ID, force = false, key = KEY) => {
    const response = await fetch(url, { method: "POST",
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify({ id, force }) })
    return { status: response.status, body: await response.json() }
  }
  try {
    const rejected = await request(ID, false, "invalid")
    assert.equal(rejected.status, 403)
    const first = await request()
    assert.equal(first.status, 200)
    assert.equal(first.body.value.entries.length, 4)
    assert.equal(first.body.value.entries[0].remainingPercent, 75)
    assert.equal(JSON.stringify(first).includes("private-access-token"), false)
    assert.equal(calls.length, 3)
    const second = await request()
    assert.equal(second.status, 200)
    assert.equal(calls.length, 3, "3-minute quota cache is reused")
    const refreshed = await request(ID, true)
    assert.equal(refreshed.status, 200)
    assert.equal(calls.length, 6, "manual refresh rereads real quota")
    const invalid = await request("a".repeat(64))
    assert.equal(invalid.status, 409)
    assert.equal(calls.length, 6)
    assert.equal(auth.status().activeAccountId, null)
  } finally { await gateway.stop() }
})
