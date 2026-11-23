import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { Readable } from "node:stream"
import { expect, test } from "bun:test"
import { createFontHttpBackend } from "../src/backend/fonts.public.js"

test("private route adapter returns false for foreign paths and closes font namespace with 404", async () => {
  const root = await mkdtemp(join(process.cwd(), "hh-font-routes-new-"))
  const fonts = createFontHttpBackend(root, { async request() { return {} } })
  const run = async (endpoint: string, method: string, body = Buffer.alloc(0)) => {
    const req = Object.assign(Readable.from([body]), { method }) as unknown as
      import("node:http").IncomingMessage
    const reply = {
      status: 0, headers: {} as Record<string, string>, data: Buffer.alloc(0),
      writeHead(status: number, headers: Record<string, string> = {}) {
        reply.status = status; reply.headers = headers; return reply
      },
      end(value?: Buffer | string) { reply.data = Buffer.from(value ?? ""); return reply },
    }
    const handled = await fonts.handle(req,
      reply as unknown as import("node:http").ServerResponse, endpoint,
      new URL("http://127.0.0.1/private/" + endpoint))
    return { ...reply, handled }
  }
  try {
    expect((await run("api", "GET")).handled).toBe(false)
    for (const [endpoint, method] of [
      ["fonts", "POST"], ["font-upload", "GET"], ["font/invalid", "GET"],
      ["font/" + "a".repeat(64), "PATCH"], ["font/%2e%2e%2fescape", "GET"],
    ]) {
      const result = await run(endpoint, method)
      expect(result.handled).toBe(true)
      expect(result.status).toBe(404)
    }
    const empty = await run("fonts", "GET")
    expect(empty.handled).toBe(true)
    expect(empty.status).toBe(200)
    expect(empty.headers).toEqual({
      "Content-Type": "application/json", "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    })
    expect(JSON.parse(empty.data.toString())).toEqual({ value: [], error: null })
    await fonts.close()
    expect((await run("fonts", "GET")).status).toBe(404)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
