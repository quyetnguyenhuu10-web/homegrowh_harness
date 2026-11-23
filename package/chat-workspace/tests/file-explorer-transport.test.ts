import { expect, test } from "bun:test"
import { error, object } from "@hh/desktop-protocol"
import { is_hh_error, normalize_error } from "@hh/error-contract"
import { createDesktopTransport } from "../src/ui/transport.js"

const protocol = { error, object, isError: is_hh_error, normalizeError: normalize_error }
const base = "http://127.0.0.1:40000/private/index.html"

function withWindow<T>(value: unknown, run: () => Promise<T>): Promise<T> {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window")
  Object.defineProperty(globalThis, "window", { configurable: true, value })
  return run().finally(() => {
    if (previous) Object.defineProperty(globalThis, "window", previous)
    else Reflect.deleteProperty(globalThis, "window")
  })
}

test("Desktop File Explorer uses authenticated native Chat command without Root HTTP or exposed grant", async () => {
  const previousFetch = globalThis.fetch
  const sent: unknown[] = []
  globalThis.fetch = (async () => { throw Error("File Explorer must not fetch Root /directory") }) as typeof fetch
  try {
    await withWindow({ desktopNative: { requestChat: async (request: unknown) => {
      sent.push(request)
      return { value: [{ name: "src", path: "C:\\repo\\src", type: "directory" }], error: null }
    } } }, async () => {
      const transport = createDesktopTransport(base, protocol)
      expect(await transport.listExplorerDirectory("c1", "C:\\repo")).toEqual([
        { name: "src", path: "C:\\repo\\src", type: "directory" },
      ])
      expect(sent).toEqual([{ method: "list_directory", conversationId: "c1", path: "C:\\repo" }])
    })
  } finally { globalThis.fetch = previousFetch }
})

test("Native File Explorer preserves original Chat errors and rejects malformed directory entries", async () => {
  const denied = { source: "chat_workspace", operation: "repository.list_directory",
    type: "state_error", message: "Outside repository", data: [{ path: "C:\\other" }], causes: [] }
  await withWindow({ desktopNative: { requestChat: async () => ({ value: null, error: denied }) } }, async () => {
    await expect(createDesktopTransport(base, protocol).listExplorerDirectory("c1", "C:\\other"))
      .rejects.toEqual(denied)
  })
  await withWindow({ desktopNative: { requestChat: async () => ({ value: [
    { name: "escape", path: "C:\\other", type: "unexpected" },
  ], error: null }) } }, async () => {
    await expect(createDesktopTransport(base, protocol).listExplorerDirectory("c1", "C:\\repo"))
      .rejects.toMatchObject({ operation: "list_directory", type: "protocol_error" })
  })
})

test("Browser-only File Explorer retains the existing Root HTTP route", async () => {
  const previousFetch = globalThis.fetch
  const requests: string[] = []
  globalThis.fetch = (async (url: URL) => {
    requests.push(String(url))
    return new Response(JSON.stringify({ value: [], error: null }))
  }) as typeof fetch
  try {
    await withWindow({}, async () => {
      expect(await createDesktopTransport(base, protocol).listExplorerDirectory("c1", "/repo")).toEqual([])
    })
    const uri = new URL(requests[0]!)
    expect(uri.pathname).toBe("/private/directory")
    expect(uri.searchParams.get("conversationId")).toBe("c1")
    expect(uri.searchParams.get("path")).toBe("/repo")
  } finally { globalThis.fetch = previousFetch }
})
