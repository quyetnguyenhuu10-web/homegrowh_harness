import { expect, test } from "bun:test"
import { createDesktopTransport } from "../../../package/chat-workspace/src/ui/transport.js"
import { error, object } from "@hh/desktop-protocol"
import { is_hh_error, normalize_error } from "@hh/error-contract"
const testTransportProtocol = { error, object, isError: is_hh_error, normalizeError: normalize_error }

test("failed localhost fetch is a dependency failure, not a protocol error", async () => {
  const original = globalThis.fetch
  let attempts = 0
  try {
    globalThis.fetch = async () => {
      attempts++
      throw new TypeError("Failed to fetch")
    }
    const transport = createDesktopTransport("http://127.0.0.1:49111/secret-session/", testTransportProtocol)
    const result = await transport.request({ method: "workspace_access_pending" })
    expect(attempts).toBe(1)
    expect(result.value).toBeNull()
    expect(result.error).toMatchObject({
      source: "desktop", operation: "chat_api", type: "dependency_error",
      data: [{ method: "workspace_access_pending",
        endpoint: "http://127.0.0.1:49111", reason: "TypeError: Failed to fetch" }],
    })
    expect(JSON.stringify(result.error)).not.toContain("secret-session")
  } finally { globalThis.fetch = original }
})

test("a recovered pending-approval request succeeds without reloading the renderer", async () => {
  const original = globalThis.fetch
  let attempts = 0
  try {
    globalThis.fetch = async () => {
      attempts++
      if (attempts === 1) throw new TypeError("Failed to fetch")
      return new Response(JSON.stringify({ value: [], error: null }), { status: 200 })
    }
    const transport = createDesktopTransport("http://127.0.0.1:49111/session/", testTransportProtocol)
    expect((await transport.request({ method: "workspace_access_pending" })).error?.type)
      .toBe("dependency_error")
    expect(await transport.request({ method: "workspace_access_pending" }))
      .toEqual({ value: [], error: null })
    expect(attempts).toBe(2)
  } finally { globalThis.fetch = original }
})

test("HTTP protocol failures still retain their response status", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async () => new Response("backend error", { status: 503 })
    const result = await createDesktopTransport("http://127.0.0.1:49111/session/", testTransportProtocol)
      .request({ method: "workspace_access_pending" })
    expect(result.error).toMatchObject({
      source: "desktop", operation: "chat_api", type: "protocol_error",
      data: [{ method: "workspace_access_pending", status: 503 }],
    })
  } finally { globalThis.fetch = original }
})

test("HTTP 503 preserves the backend HHError and its original nested causes", async () => {
  const original = globalThis.fetch
  const upstream = {
    source: "model_protocol", operation: "receive_model_event", type: "provider_error",
    message: "response protection is unavailable",
    data: [{ event: { type: "error", error: { type: "internal_error" } } }], causes: [],
  }
  const backend = {
    source: "sessions_v2", operation: "request", type: "dependency_error",
    message: "Provider request could not be completed", data: [],
    causes: [upstream],
  }
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ value: null, error: backend }), {
      status: 503, headers: { "content-type": "application/json" },
    })
    const result = await createDesktopTransport("http://127.0.0.1:49111/session/", testTransportProtocol)
      .request({ method: "workspace_access_pending" })
    expect(result.value).toBeNull()
    expect(result.error).toEqual(backend)
    expect(result.error?.causes[0]?.message).toBe("response protection is unavailable")
  } finally { globalThis.fetch = original }
})

test("a successful HTTP response may still carry a genuine backend error", async () => {
  const original = globalThis.fetch
  const backend = {
    source: "chat_workspace", operation: "send", type: "dependency_error",
    message: "Original Session failure", data: [{ nativeExitCode: 17 }], causes: [],
  }
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ value: null, error: backend }), { status: 200 })
    const result = await createDesktopTransport("http://127.0.0.1:49111/session/", testTransportProtocol)
      .request({ method: "workspace_access_pending" })
    expect(result.error).toEqual(backend)
  } finally { globalThis.fetch = original }
})

test("an error-only HTTP envelope retains native HHError without a value field", async () => {
  const original = globalThis.fetch
  const failure = {
    source: "sessions_v2", operation: "request", type: "dependency_error",
    message: "Original native error without a value field",
    data: [{ exitCode: 101 }], causes: [],
  }
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ error: failure }), { status: 500 })
    const result = await createDesktopTransport("http://127.0.0.1:49111/session/", testTransportProtocol)
      .request({ method: "workspace_access_pending" })
    expect(result.value).toBeNull()
    expect(result.error).toEqual(failure)
  } finally { globalThis.fetch = original }
})

test("invalid HTTP reply keeps the raw body and decoding cause instead of a generic error", async () => {
  const original = globalThis.fetch
  try {
    globalThis.fetch = async () => new Response("real upstream detail", { status: 502 })
    const result = await createDesktopTransport("http://127.0.0.1:49111/session/", testTransportProtocol)
      .request({ method: "workspace_access_pending" })
    expect(result.error).toMatchObject({
      source: "desktop", operation: "chat_api", type: "protocol_error",
      data: [{ method: "workspace_access_pending", status: 502, body: "real upstream detail" }],
    })
    expect(result.error?.causes).toHaveLength(1)
  } finally { globalThis.fetch = original }
})
