import { error, object } from "@hh/desktop-protocol"
import { normalize_error, is_hh_error } from "@hh/error-contract"
const testTransportProtocol = { error, object, isError: is_hh_error, normalizeError: normalize_error }
import { expect, test } from "bun:test"
import { createDesktopTransport } from "../src/ui/transport.js"
const id = "f".repeat(64)
const font = { id, family: `HHFont_${id}`, name: "Local.woff2", format: "woff2", size: 4 }
test("font transport uses the existing private base and decodes all metadata/binary operations", async () => {
  const previous = globalThis.fetch
  const requests: Array<{ url: string; method: string }> = []
  globalThis.fetch = (async (url, init) => {
    const address = String(url), method = init?.method ?? "GET"
    requests.push({ url: address, method })
    if (address.endsWith(`font/${id}`) && method === "GET") return new Response(new Uint8Array([1, 2, 3, 4]))
    const value = method === "DELETE" ? [] : address.includes("font-upload") ? font : [font]
    return new Response(JSON.stringify({ value, error: null }))
  }) as typeof fetch
  try {
    const client = createDesktopTransport("http://127.0.0.1:7777/private/", testTransportProtocol)
    expect(await client.listFonts()).toEqual([font])
    expect(await client.uploadFont(new File(["font"], "Local.woff2"))).toEqual(font)
    expect(new Uint8Array(await client.fontBytes(id))).toEqual(new Uint8Array([1, 2, 3, 4]))
    expect(await client.removeFont(id)).toEqual([])
    expect(requests.map(entry => entry.method)).toEqual(["GET", "POST", "GET", "DELETE"])
    expect(requests.every(entry => entry.url.startsWith("http://127.0.0.1:7777/private/"))).toBe(true)
    const count = requests.length
    await expect(client.fontBytes("../outside")).rejects.toMatchObject({ type: "protocol_error" })
    expect(requests.length).toBe(count)
  } finally { globalThis.fetch = previous }
})
test("font transport preserves backend six-field errors and rejects malformed metadata", async () => {
  const previous = globalThis.fetch
  const root = { source: "font_store", operation: "read", type: "filesystem_error", message: "denied",
    data: [{ code: 5 }], causes: [] }
  try {
    const client = createDesktopTransport("http://127.0.0.1:7777/private/", testTransportProtocol)
    globalThis.fetch = (async () => new Response(JSON.stringify({ value: null, error: root }), { status: 422 })) as typeof fetch
    await expect(client.listFonts()).rejects.toEqual(root)
    await expect(client.fontBytes(id)).rejects.toEqual(root)
    await expect(client.removeFont(id)).rejects.toEqual(root)
    globalThis.fetch = (async () => new Response(JSON.stringify({ value: [{ ...font, family: "wrong family" }], error: null }))) as typeof fetch
    await expect(client.listFonts()).rejects.toMatchObject({ operation: "font_list", type: "protocol_error" })
  } finally { globalThis.fetch = previous }
})
