import { is_hh_error, normalize_error } from "@hh/error-contract"
import { error, object } from "@hh/desktop-protocol"
const testTransportProtocol = { error, object, isError: is_hh_error, normalizeError: normalize_error }
import { afterEach, expect, test } from "bun:test"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { HHError } from "@hh/error-contract"
import { createDesktopTransport } from "../../package/chat-workspace/src/ui/transport.js"
import { createSessionRowRam } from "../src/backend/session_row_ram.js"
import { addRepo } from "../../package/chat-workspace/src/backend/legacy_manager.public.js"
import { createToolStatusParser } from "@hh/tool-status"

const original: HHError = {
  source: "native", operation: "CreateFileW", type: "system_error", message: "Access denied",
  data: [{ code: 5, api: "CreateFileW", path: "original-path", payload: { bytes: [1, 2] } }],
  causes: [{ source: "os", operation: "open", type: "system_error", message: "Root cause",
    data: [{ category: "system", code: 5 }], causes: [] }],
}
const base = "http://127.0.0.1:12345/private-token/index.html"
const request = { method: "cancel", conversationId: "conversation" } as const
const globals = { fetch: globalThis.fetch, XMLHttpRequest: globalThis.XMLHttpRequest,
  EventSource: globalThis.EventSource, Image: globalThis.Image }
afterEach(() => { Object.assign(globalThis, globals) })

for (const status of [200, 422, 500, 503]) test(`HTTP ${status} preserves the complete backend error tree`, async () => {
  globalThis.fetch = (async () => new Response(JSON.stringify({ value: null, error: original }), { status })) as typeof fetch
  expect(await createDesktopTransport(base, testTransportProtocol).request(request)).toEqual({ value: null, error: original })
})

test("fetch failure preserves native properties and nested causes", async () => {
  const cause = Object.assign(new TypeError("fetch failed", { cause: original }), { code: "ECONNRESET" })
  globalThis.fetch = (async () => { throw cause }) as typeof fetch
  const result = await createDesktopTransport(base, testTransportProtocol).request(request)
  expect(result.error).toMatchObject({ type: "dependency_error", causes: [{
    message: "fetch failed", data: [expect.objectContaining({ code: "ECONNRESET", name: "TypeError" })],
    causes: [original],
  }] })
  expect(is_hh_error(result.error)).toBe(true)
})

test("invalid HTTP body retains status, body and the decoder exception", async () => {
  globalThis.fetch = (async () => new Response("not JSON", { status: 503 })) as typeof fetch
  const result = await createDesktopTransport(base, testTransportProtocol).request(request)
  expect(result.error).toMatchObject({ data: [expect.objectContaining({ status: 503, body: "not JSON" })],
    causes: [expect.objectContaining({ type: "protocol_error" })] })
})

test("a contradictory or malformed Result cannot be reported as success", async () => {
  for (const packet of [{ value: true, error: original }, { value: null, error: { message: "broken" } }]) {
    globalThis.fetch = (async () => new Response(JSON.stringify(packet))) as typeof fetch
    const result = await createDesktopTransport(base, testTransportProtocol).request(request)
    expect(result.value).toBeNull()
    expect(is_hh_error(result.error)).toBe(true)
    expect(result.error?.data).toContainEqual(expect.objectContaining({ payload: packet }))
  }
})

test("upload rejection forwards HHError rather than reconstructing Error(message)", async () => {
  class Xhr {
    upload = {}; responseText = JSON.stringify({ value: null, error: original }); status = 422
    onload = () => {}; open() {}; setRequestHeader() {}; send() { queueMicrotask(() => this.onload()) }
  }
  globalThis.XMLHttpRequest = Xhr as never
  await expect(createDesktopTransport(base, testTransportProtocol).uploadImage!("conversation", new File([], "image.png"), () => {}))
    .rejects.toEqual(original)
})

test("preview decoder failure retains its original error tree", async () => {
  class Xhr {
    upload = {}; responseText = JSON.stringify({ value: { id: "a".repeat(64), mime: "image/png", size: 1 }, error: null }); status = 200
    onload = () => {}; open() {}; setRequestHeader() {}; send() { queueMicrotask(() => this.onload()) }
  }
  class Preview { src = ""; async decode() { throw original } }
  globalThis.XMLHttpRequest = Xhr as never
  globalThis.Image = Preview as never
  await expect(createDesktopTransport(base, testTransportProtocol).uploadImage!("conversation", new File([], "image.png"), () => {}))
    .rejects.toMatchObject({ causes: [original] })
})

test("SSE observer errors are not relabelled as decode failures", () => {
  let receive: ((event: { data: string }) => void) | undefined
  class Sse {
    set onmessage(listener: (event: { data: string }) => void) { receive = listener }
    close() {}
  }
  globalThis.EventSource = Sse as never
  const received: unknown[] = []
  const unsubscribe = createDesktopTransport(base, testTransportProtocol).subscribe(event => {
    if (event.type === "status") throw original
    received.push(event)
  })
  try {
    receive!({ data: JSON.stringify({ type: "status", text: "test" }) })
    expect(received).toEqual([{ type: "error", error: original }])
    receive!({ data: "{broken" })
    expect(received[1]).toMatchObject({ type: "error", error: { operation: "event_stream",
      causes: [expect.objectContaining({ type: "protocol_error" })] } })
  } finally { unsubscribe() }
})

test("row router preserves postMessage DataCloneError metadata", async () => {
  const ram = createSessionRowRam({ isError: is_hh_error, normalizeError: normalize_error })
  try {
    await expect(ram.remember("owner", { id: "row", type: "tool", name: "test", payload: { callback() {} } }))
      .rejects.toMatchObject({ operation: "remember", causes: [expect.objectContaining({
        data: expect.arrayContaining([expect.objectContaining({ name: "DataCloneError" })]),
      })] })
  } finally { await ram.dispose() }
})

test("filesystem manager captures errno/syscall and parser failures without mutating existing conversations", async () => {
  const root = await mkdtemp(join(tmpdir(), "hh-error-manager-"))
  try {
    const workspace = join(root, "workspace"), storage = join(root, "db")
    await expect(addRepo(workspace, "chat", storage)).rejects.toMatchObject({
      data: expect.arrayContaining([expect.objectContaining({ code: "ENOENT", syscall: expect.any(String), errno: expect.any(Number), path: workspace })]),
    })
    await mkdir(workspace)
    const first = await addRepo(workspace, "chat", storage)
    await writeFile(first.repo_json_path, "{broken")
    await expect(addRepo(workspace, "next", storage)).rejects.toMatchObject({ type: "state_error",
      causes: [expect.objectContaining({ type: "protocol_error" })] })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test("DSL serialization preserves structured exceptions unchanged in causes", () => {
  try { createToolStatusParser({ toJSON() { throw original } }); throw Error("Expected rejection") }
  catch (cause) { expect(cause).toMatchObject({ causes: [original] }) }
})

