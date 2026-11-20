import { isTextAppearance } from "@hh/desktop-protocol"
import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { Readable } from "node:stream"
import { normalize_error } from "@hh/error-contract"
import { isRequest } from "../../desktop_protocol/src/protocol.public.js"
import { createUiState } from "../../../backend/src/backend/ui_state.js"
import { createCustomFonts } from "../../../backend/src/backend/custom_fonts.public.js"
import { createWorkspaceServerOwner } from "../../../backend/src/server.shared_leaf.js"

// Inject only node:http's listener into the actual server owner. Run the
// production HTTP implementation against real streams and font storage
// without opening a network listener.

test("font routes enforce token/origin/IDs and preserve Result failures without a network listener", async () => {
  const root = await mkdtemp(join(process.cwd(), "hh-font-routes-"))
  let listener!: (request: unknown, response: unknown) => Promise<void>
  const http = {
    listening: true,
    once() {},
    listen(_port: number, _host: string, done: () => void) { done() },
    address: () => ({ port: 9099 }),
    closeAllConnections() {},
    close(done: () => void) { http.listening = false; done() },
  }
  const createServer = (handler: typeof listener) => { listener = handler; return http }
  const { openChatWorkspaceServer: open } = createWorkspaceServerOwner({
    createServer: createServer as unknown as typeof import("node:http").createServer,
    normalize_error, isRequest,
  })
  const state = await createUiState(root, isTextAppearance)
  const fonts = createCustomFonts(root, state, normalize_error)
  const server = await open(root, async () => ({}), undefined, undefined, fonts)
  const base = new URL(server.url).pathname.slice(0, -"index.html".length)
  const send = async (endpoint: string, method = "GET", body = Buffer.alloc(0), origin?: string, path?: string) => {
    const request = Object.assign(Readable.from([body], { objectMode: false }), {
      method, url: path ?? base + endpoint, headers: { host: "127.0.0.1:9099", origin },
    })
    const response = {
      status: 0, headers: {} as Record<string, string>, body: Buffer.alloc(0), headersSent: false,
      writeHead(status: number, headers?: Record<string, string>) {
        response.status = status; response.headers = headers ?? {}; response.headersSent = true; return response
      },
      end(value?: string | Buffer) { response.body = Buffer.from(value ?? ""); return response },
    }
    await listener(request, response)
    return response
  }
  try {
    expect((await send("fonts", "GET", undefined, "https://unrelated.example")).status).toBe(403)
    expect((await send("fonts", "GET", undefined, undefined, "/fonts")).status).toBe(404)
    expect(JSON.parse((await send("fonts")).body.toString())).toEqual({ value: [], error: null })
    const data = Buffer.from("wOF2local-font")
    const uploaded = await send("font-upload?name=Local.WOFF2", "POST", data)
    expect(uploaded.status).toBe(200)
    const result = JSON.parse(uploaded.body.toString())
    expect(result.error).toBeNull()
    const font = result.value
    expect(font.family).toBe(`HHFont_${font.id}`)
    expect(JSON.parse((await send("fonts")).body.toString()).value).toEqual([font])
    const loaded = await send("font/" + font.id)
    expect(loaded.status).toBe(200)
    expect(loaded.headers["Content-Type"]).toBe("font/woff2")
    expect(loaded.body).toEqual(data)
    for (const [name, bytes] of [["bad.exe", data], ["bad.woff2", Buffer.from("oops")],
      ["large.woff2", Buffer.concat([data, Buffer.alloc(8 * 1024 * 1024)])]] as const) {
      const failed = await send("font-upload?name=" + name, "POST", bytes)
      expect(failed.status).toBe(422)
      const envelope = JSON.parse(failed.body.toString())
      expect(envelope.value).toBeNull()
      expect(Object.keys(envelope.error).sort()).toEqual(["causes", "data", "message", "operation", "source", "type"])
    }
    expect((await send("font/not-an-id", "DELETE")).status).toBe(404)
    expect((await send("font/%2e%2e%2fescape")).status).toBe(404)
    expect(JSON.parse((await send("font/" + font.id, "DELETE")).body.toString())).toEqual({ value: [], error: null })
    const missing = await send("font/" + font.id)
    expect(missing.status).toBe(422)
    expect(JSON.parse(missing.body.toString()).error.operation).toBe("read_font")
  } finally { await server.close(); await rm(root, { recursive: true, force: true }) }
})
