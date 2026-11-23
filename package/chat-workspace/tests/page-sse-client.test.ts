import { expect, test } from "bun:test"
import { error, object } from "@hh/desktop-protocol"
import { is_hh_error, normalize_error } from "@hh/error-contract"
import { createDesktopTransport } from "../src/ui/transport.js"

const protocol = { error, object, isError: is_hh_error, normalizeError: normalize_error }

test("Workspace page request negotiates bounded Root SSE and returns the original page Result", async () => {
  const originalFetch = globalThis.fetch
  const result = { value: { type: "batch", direction: "older", mutations: [],
    response: { requestId: 19, hasMore: true, hasOlder: true, hasNewer: true } }, error: null }
  const bytes = new TextEncoder().encode(JSON.stringify(result))
  const base64 = btoa(String.fromCharCode(...bytes))
  let observedAccept = ""
  globalThis.fetch = (async (_url, init) => {
    observedAccept = String((init?.headers as Record<string, string>)?.Accept)
    return new Response(`event: page-part\nid: 0\ndata: ${base64}\n\n`
      + `event: page-end\nid: 1\ndata: 1:${bytes.length}\n\n`, {
      headers: { "content-type": "text/event-stream; charset=utf-8" },
    })
  }) as typeof fetch
  try {
    const transport = createDesktopTransport("http://127.0.0.1:8888/token/", protocol)
    const page = await transport.request({ method: "page", conversationId: "c", viewId: "v",
      page: { type: "page", direction: "older", requestId: 19 } })
    expect(page).toEqual(result)
    expect(observedAccept).toContain("text/event-stream")
  } finally { globalThis.fetch = originalFetch }
})

test("Workspace page transport preserves old JSON replies and fails closed on truncated SSE", async () => {
  const originalFetch = globalThis.fetch
  const transport = createDesktopTransport("http://127.0.0.1:8888/token/", protocol)
  const request = { method: "page" as const, conversationId: "c", viewId: "v",
    page: { type: "page" as const, direction: "newer" as const, requestId: 20 } }
  try {
    globalThis.fetch = (async () => new Response(JSON.stringify({ value: false, error: null }),
      { headers: { "content-type": "application/json" } })) as typeof fetch
    expect(await transport.request(request)).toEqual({ value: false, error: null })
    globalThis.fetch = (async () => new Response("event: page-part\nid: 0\ndata: e30=\n\n",
      { headers: { "content-type": "text/event-stream" } })) as typeof fetch
    const failure = await transport.request(request)
    expect(failure.value).toBeNull()
    expect(failure.error).toMatchObject({ source: "desktop", operation: "chat_api",
      message: expect.any(String), causes: expect.any(Array) })
  } finally { globalThis.fetch = originalFetch }
})
