import test from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { fileURLToPath, pathToFileURL } from "node:url"

const generated = fileURLToPath(new URL("../dist/index.js", import.meta.url))
const { createGateway, toAntigravityRequest, createAntigravityApplication } = await import(pathToFileURL(generated).href)
const plugin = createAntigravityApplication({ readKey: () => null })
const LOCAL_KEY = "gateway-testing-local-key-1234567890abcdef"

async function unusedPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>(done => server.listen(0, "127.0.0.1", done))
  const address = server.address()
  assert.ok(address && typeof address !== "string")
  const port = address.port
  await new Promise<void>(done => server.close(() => done()))
  return port
}

function authFixture() {
  let accessCalls = 0
  const manager = {
    load: async () => ({}),
    status: () => ({ connected: true, activeAccountId: "selected-account",
      accounts: [{ id: "selected-account", label: "fixture" }] }),
    access: async (accountId?: string) => {
      assert.equal(accountId, "selected-account")
      accessCalls++
      return { token: "private-google-token", accountId, projectId: "test-project" as string | null }
    },
    close: async () => {},
    beginLogin: async () => ({ authorize_url: "https://accounts.google.com" }),
    select: async () => ({}), disconnect: async () => ({}), remove: async () => ({}),
  }
  return { manager, count: () => accessCalls }
}

const request = {
  model: "antigravity/gemini-3.1-pro",
  reasoning: { effort: "high" },
  stream: true,
  input: [{ role: "user", content: [{ type: "input_text", text: "Hello" }] }],
}

test("Every registered model has an Antigravity wire mapping within the Host model cap", async () => {
  const result = await plugin.request("extension_models", {})
  assert.equal(result.error, null)
  assert.ok(result.value.length > 6 && result.value.length <= 32)
  const ids = result.value.map((model: { model_id: string }) => model.model_id)
  assert.equal(new Set(ids).size, ids.length)
  for (const model of result.value) {
    assert.match(model.model_id, /^antigravity\//)
    assert.equal(model.active_endpoint, "http://127.0.0.1:20128/v1/antigravity/responses")
    const wire = toAntigravityRequest({ ...request, reasoning: model.reasoning_efforts.length
      ? { effort: model.reasoning_effort } : undefined, model: model.model_id }, {
      projectId: "test-project", model: model.model_id, sessionId: "model-validation",
    })
    assert.equal(typeof wire.model, "string")
    assert.ok(wire.model.length > 0)
    assert.equal(new Set(model.reasoning_efforts).size, model.reasoning_efforts.length)
    assert.ok(model.reasoning_efforts.length === 0 ||
      model.reasoning_efforts.includes(model.reasoning_effort))
  }
  assert.equal(ids.includes("antigravity/gemini-4-carbon-high"), false,
    "Reasoning levels are choices within a model, never separate menu models")
  assert.equal(ids.includes("antigravity/gemini-4-carbon"), true)
})

test("Antigravity model registration uses per-family context windows, not a fixed 128K", async () => {
  const result = await plugin.request("extension_models", {})
  assert.equal(result.error, null)
  const limits: Record<string, { context: number; compact: number }> = {
    "gemini-4-carbon": { context: 1_048_576, compact: 838_860 },
    "gemini-4-argon": { context: 1_048_576, compact: 838_860 },
    "gemini-3.8-flash": { context: 1_048_576, compact: 838_860 },
    "gemini-3.7-flash": { context: 1_048_576, compact: 838_860 },
    "gemini-3.6-flash": { context: 1_048_576, compact: 838_860 },
    "gemini-3.1-pro": { context: 1_048_576, compact: 838_860 },
    "claude-sonnet-5-5": { context: 1_000_000, compact: 800_000 },
    "claude-opus-5-5": { context: 1_000_000, compact: 800_000 },
    "claude-sonnet-4-6": { context: 250_000, compact: 200_000 },
    "claude-opus-4-6-thinking": { context: 250_000, compact: 200_000 },
    "gpt-oss-120b-medium": { context: 131_072, compact: 104_857 },
  }
  const received = new Map(result.value.map((model: { model_id: string }) =>
    [model.model_id, model]))
  assert.equal(received.size, Object.keys(limits).length)
  for (const [id, expected] of Object.entries(limits)) {
    const model = received.get("antigravity/" + id) as
      | { context_limit: number; compact_threshold: number } | undefined
    assert.ok(model, "Missing model " + id)
    assert.equal(model.context_limit, expected.context, id + " context window")
    assert.equal(model.compact_threshold, expected.compact,
      id + " explicitly declared compaction threshold")
  }
})

test("Direct gateway preserves localhost auth and streams Responses, without 9Router", async () => {
  const port = await unusedPort()
  const { manager, count } = authFixture()
  let calls = 0
  const gateway = createGateway({ port, apiKey: LOCAL_KEY, auth: manager,
    fetchImpl: async (url: string, options: RequestInit) => {
      assert.equal(url, "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse")
      assert.equal((options.headers as Record<string,string>).Authorization, "Bearer private-google-token")
      const body = JSON.parse(String(options.body))
      assert.equal(body.project, "test-project")
      assert.equal(body.model, "gemini-pro-agent")
      calls++
      return new Response('data: {"response":{"candidates":[{"content":{"parts":[{"text":"Antigravity direct"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":3,"thoughtsTokenCount":1,"cachedContentTokenCount":2,"promptTokensDetails":[{"modality":"TEXT","tokenCount":3}]}}}\n\n',
        { status: 200, headers: { "Content-Type": "text/event-stream" } })
    },
  })
  await gateway.start()
  try {
    const unauthorized = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
      method: "POST", body: JSON.stringify(request), headers: { "Content-Type": "application/json" },
    })
    assert.equal(unauthorized.status, 403)
    const response = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
      method: "POST", body: JSON.stringify(request),
      headers: { Authorization: "Bearer " + LOCAL_KEY,
        "Content-Type": "application/json", "X-HH-Conversation-ID": "conversation_test_123" },
    })
    assert.equal(response.status, 200)
    assert.match(response.headers.get("content-type") || "", /text\/event-stream/)
    const raw = await response.text()
    const events = raw.split(/\n\n/).filter(Boolean)
      .map(frame => JSON.parse(frame.replace(/^data: /, "")))
    assert.deepEqual(events.map(item => item.type),
      ["response.created", "response.output_text.delta", "response.output_item.done", "response.completed"])
    assert.equal(events[2].item.content[0].text, "Antigravity direct")
    assert.equal(events[3].response.usage.total_tokens, 7)
    assert.equal(events[3].response.usage.input_tokens_details.cached_tokens, 2)
    assert.equal(events[3].response.usage.output_tokens_details.reasoning_tokens, 1)
    assert.equal(events[3].response.usage_metadata.cachedContentTokenCount, 2)
    assert.deepEqual(events[3].response.usage_metadata.promptTokensDetails,
      [{ modality: "TEXT", tokenCount: 3 }])
    assert.equal(calls, 1)
    assert.equal(count(), 1)
  } finally { await gateway.stop() }
})

test("One Antigravity model forwards different selected reasoning levels to distinct upstream variants", async () => {
  const port = await unusedPort()
  const { manager } = authFixture()
  const seen: Array<{ model: string; level: string }> = []
  const gateway = createGateway({ port, apiKey: LOCAL_KEY, auth: manager,
    fetchImpl: async (_url: string, options: RequestInit) => {
      const body = JSON.parse(String(options.body))
      seen.push({ model: body.model, level: body.request.generationConfig.thinkingConfig.thinkingLevel })
      return new Response('data: {"response":{"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}}\n\n',
        { status: 200, headers: { "Content-Type": "text/event-stream" } })
    }
  })
  await gateway.start()
  try {
    for (const effort of ["low", "high"]) {
      const response = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
        method: "POST",
        headers: { Authorization: "Bearer " + LOCAL_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({ ...request,
          model: "antigravity/gemini-4-carbon", reasoning: { effort } })
      })
      assert.equal(response.status, 200)
      assert.match(await response.text(), /response.completed/)
    }
    assert.deepEqual(seen, [
      { model: "gemini-4-carbon-low", level: "low" },
      { model: "gemini-4-carbon-high", level: "high" }
    ])
  } finally { await gateway.stop() }
})

test("Gateway forwards a request without Code Assist project using the 9Router executor fallback", async () => {
  const port = await unusedPort()
  const { manager } = authFixture()
  manager.access = async (accountId?: string) => {
    assert.equal(accountId, "selected-account")
    return { token: "private-google-token", accountId, projectId: null }
  }
  let upstreamProject: string | null = null
  const gateway = createGateway({ port, apiKey: LOCAL_KEY, auth: manager,
    fetchImpl: async (_url: string, options: RequestInit) => {
      upstreamProject = JSON.parse(String(options.body)).project
      return new Response('data: {"response":{"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}}\n\n',
        { status: 200, headers: { "Content-Type": "text/event-stream" } })
    },
  })
  await gateway.start()
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
      method: "POST", body: JSON.stringify(request),
      headers: { Authorization: "Bearer " + LOCAL_KEY, "Content-Type": "application/json" }
    })
    assert.equal(response.status, 200)
    assert.match(upstreamProject ?? "", /^(useful|bright|swift|calm|bold)-(fuze|wave|spark|flow|core)-[0-9a-f]{5}$/)
  } finally { await gateway.stop() }
})

test("Upstream HTTP 429 preserves status and does not retry or switch accounts", async () => {
  const port = await unusedPort()
  const { manager } = authFixture()
  let calls = 0
  const gateway = createGateway({ port, apiKey: LOCAL_KEY, auth: manager,
    fetchImpl: async () => { calls++; return new Response("quota reached", {
      status: 429, headers: { "retry-after": "120" },
    }) },
  })
  await gateway.start()
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
      method: "POST", body: JSON.stringify(request),
      headers: { Authorization: "Bearer " + LOCAL_KEY, "Content-Type": "application/json" },
    })
    assert.equal(response.status, 429)
    const body = await response.json()
    assert.equal(body.error.data[0].status_code, 429)
    assert.equal(body.error.data[0].retry_after, "120")
    assert.equal(body.error.data[0].upstream_body, "quota reached")
    assert.match(body.error.message, /quota reached/)
    assert.equal(calls, 1)
  } finally { await gateway.stop() }
})

test("Upstream HTTP 400 preserves Google's complete JSON error and wire model", async () => {
  const port = await unusedPort()
  const { manager } = authFixture()
  const recorded: any[] = []
  const googleBody = JSON.stringify({ error: {
    code: 400, status: "INVALID_ARGUMENT",
    message: "Invalid value at 'request.generation_config.thinking_config.thinking_level'",
    details: [{ "@type": "type.googleapis.com/google.rpc.BadRequest",
      fieldViolations: [{ field: "request.generation_config.thinking_config.thinking_level",
        description: "Not supported" }] }]
  } })
  const gateway = createGateway({ port, apiKey: LOCAL_KEY, auth: manager,
    onError: (error: Record<string, unknown>) => recorded.push(error),
    fetchImpl: async () => new Response(googleBody, {
      status: 400, statusText: "Bad Request", headers: {
        "Content-Type": "application/json", "X-Request-Id": "google-request-123"
      }
    })
  })
  await gateway.start()
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
      method: "POST", body: JSON.stringify({ ...request, model: "antigravity/gemini-3.8-flash",
        reasoning: { effort: "medium" } }),
      headers: { Authorization: "Bearer " + LOCAL_KEY, "Content-Type": "application/json" }
    })
    assert.equal(response.status, 400)
    const { error } = await response.json()
    assert.deepEqual(Object.keys(error).sort(), ["causes", "data", "message", "operation", "source", "type"])
    assert.equal(error.source, "antigravity")
    assert.equal(error.operation, "upstream_request")
    assert.equal(error.type, "http_error")
    assert.match(error.message, /INVALID_ARGUMENT|Invalid value/)
    assert.equal(error.data[0].status_code, 400)
    assert.equal(error.data[0].status_text, "Bad Request")
    assert.equal(error.data[0].request_id, "google-request-123")
    assert.equal(error.data[0].upstream_model, "gemini-3.8-flash-medium")
    assert.equal(error.data[0].requested_model, "antigravity/gemini-3.8-flash")
    assert.equal(error.data[0].reasoning_effort, "medium")
    assert.equal(error.data[0].upstream_body, googleBody)
    assert.deepEqual(error.data[0].upstream_response, JSON.parse(googleBody))
    assert.deepEqual(recorded, [error], "Error log receives identical raw upstream details")
  } finally { await gateway.stop() }
})

test("Upstream SSE errors preserve the original event packet rather than only status and code", async () => {
  const port = await unusedPort()
  const { manager } = authFixture()
  const packet = JSON.stringify({ error: {
    code: 400, status: "INVALID_ARGUMENT", message: "A tool field is invalid",
    details: [{ field: "tools[0].functionDeclarations[0].parameters" }]
  } })
  const gateway = createGateway({ port, apiKey: LOCAL_KEY, auth: manager,
    fetchImpl: async () => new Response(`event: error\ndata: ${packet}\n\n`, {
      status: 200, headers: { "Content-Type": "text/event-stream" }
    })
  })
  await gateway.start()
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
      method: "POST", body: JSON.stringify(request),
      headers: { Authorization: "Bearer " + LOCAL_KEY, "Content-Type": "application/json" }
    })
    assert.equal(response.status, 200)
    const raw = await response.text()
    const event = raw.split("\n\n").filter(Boolean).map(frame => {
      const line = frame.split("\n").find(line => line.startsWith("data: "))
      return line ? JSON.parse(line.slice(6)) : null
    }).find(value => value?.type === "response.failed")
    assert.ok(event)
    assert.equal(event.response.error.message, "A tool field is invalid")
    assert.equal(event.response.error.data[0].upstream_body, packet)
    assert.deepEqual(event.response.error.data[0].upstream_response, JSON.parse(packet))
  } finally { await gateway.stop() }
})

test("Successful HTTP with empty Antigravity SSE is a protocol failure, not a completed answer", async () => {
  const port = await unusedPort()
  const { manager } = authFixture()
  const gateway = createGateway({ port, apiKey: LOCAL_KEY, auth: manager,
    fetchImpl: async () => new Response("", {
      status: 200, headers: { "content-type": "text/event-stream" },
    }),
  })
  await gateway.start()
  try {
    const response = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
      method: "POST", body: JSON.stringify(request),
      headers: { Authorization: "Bearer " + LOCAL_KEY, "Content-Type": "application/json" },
    })
    assert.equal(response.status, 200)
    const body = await response.text()
    assert.match(body, /"type":"response.failed"/)
    assert.doesNotMatch(body, /"type":"response.completed"/)
  } finally { await gateway.stop() }
})
