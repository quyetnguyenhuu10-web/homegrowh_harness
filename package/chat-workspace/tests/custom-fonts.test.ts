import { createHash } from "node:crypto"
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from "node:fs/promises"
import { join } from "node:path"
import { Readable } from "node:stream"
import { expect, test } from "bun:test"
import type { DesktopRequest } from "@hh/desktop-protocol/types"
import { createFontHttpBackend } from "../src/backend/fonts.public.js"

const data = (signature = "wOF2", suffix = "font") =>
  Buffer.concat([Buffer.from(signature, "latin1"), Buffer.from(suffix)])
const idOf = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex")
const appearance = (family: string) => ({
  ai: { fontFamily: family, color: "#ABCDEF" },
  user: { fontFamily: "serif", color: "" },
  tool: { fontFamily: family, color: "" },
  repository: { fontFamily: "", color: "" },
  conversation: { fontFamily: family, color: "" },
})
const preferences = (family = "") => ({
  locale: "en" as const, showTodoList: true, showThinking: true,
  userBubbleColor: "#212225", webKeywordColor: "#ABCDEF",
  maxRequestRetries: 3, textAppearance: appearance(family),
})
type Prefs = ReturnType<typeof preferences>
function host(initial: Prefs = preferences()) {
  let saved = initial
  const calls: DesktopRequest[] = []
  return {
    calls, current: () => saved,
    async request(request: DesktopRequest) {
      calls.push(request)
      if (request.method === "bootstrap") return { uiPreferences: saved }
      if (request.method === "set_ui_preferences") {
        saved = request.preferences as Prefs
        return saved
      }
      throw Error("Unexpected host method")
    },
  }
}
async function temporary(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(process.cwd(), "hh-font-new-"))
  try { await run(root) } finally { await rm(root, { recursive: true, force: true }) }
}
async function invoke(owner: ReturnType<typeof createFontHttpBackend>, path: string,
  method = "GET", body = Buffer.alloc(0)) {
  const request = Object.assign(Readable.from([body], { objectMode: false }), { method,
    url: "/private/" + path }) as unknown as import("node:http").IncomingMessage
  const response = {
    status: 0, headers: {} as Record<string, string>, body: Buffer.alloc(0),
    writeHead(status: number, headers: Record<string, string> = {}) {
      response.status = status; response.headers = headers; return response
    },
    end(value?: string | Buffer) { response.body = Buffer.from(value ?? ""); return response },
  }
  const url = new URL("http://127.0.0.1/private/" + path)
  const endpoint = path.split("?")[0]!
  const handled = await owner.handle(request, response as unknown as import("node:http").ServerResponse,
    endpoint, url)
  return { ...response, handled, json: () => JSON.parse(response.body.toString()) }
}

test("font bytes persist in an independent manifest; duplicate upload and remove reset saved appearance", () =>
  temporary(async root => {
    const legacyPath = join(root, "tmp", "chat-workspace-ui.json")
    await mkdir(join(root, "tmp"), { recursive: true })
    const oldState = { collapsedRepositories: ["D:/repo"], preferences: preferences() }
    await writeFile(legacyPath, JSON.stringify(oldState))
    const ownerHost = host()
    const owner = createFontHttpBackend(root, ownerHost)
    const bytes = data()
    const first = (await invoke(owner, "font-upload?name=Local.woff2", "POST", bytes)).json().value
    expect(first).toEqual({ id: idOf(bytes), family: "HHFont_" + idOf(bytes),
      name: "Local.woff2", format: "woff2", size: bytes.length })
    const duplicate = (await invoke(owner, "font-upload?name=Other.WOFF2", "POST", bytes)).json().value
    expect(duplicate).toEqual(first)
    expect((await invoke(owner, "fonts")).json().value).toEqual([first])
    expect(ownerHost.calls).toHaveLength(0)
    await owner.close()
    const savedRaw = await readFile(legacyPath, "utf8")
    expect(savedRaw).toBe(JSON.stringify(oldState))
    const newHost = host(preferences(first.family))
    const restarted = createFontHttpBackend(root, newHost)
    const loaded = await invoke(restarted, "font/" + first.id)
    expect(loaded.status).toBe(200)
    expect(loaded.headers["Content-Type"]).toBe("font/woff2")
    expect(loaded.body).toEqual(bytes)
    const removed = await invoke(restarted, "font/" + first.id, "DELETE")
    expect(removed.json()).toEqual({ value: [], error: null })
    expect(newHost.calls.map(item => item.method)).toEqual(["bootstrap", "set_ui_preferences"])
    expect(newHost.current()).toEqual({
      ...preferences(first.family),
      textAppearance: { ...appearance(first.family),
        ai: { fontFamily: "", color: "#ABCDEF" },
        tool: { fontFamily: "", color: "" },
        conversation: { fontFamily: "", color: "" } },
    })
    expect(await readdir(join(root, "tmp", "fonts", "assets"))).toEqual([])
    expect(JSON.parse(await readFile(join(root, "tmp", "fonts", "manifest.json"), "utf8")).customFonts)
      .toEqual([])
    expect((await invoke(createFontHttpBackend(root, host()), "fonts")).json().value).toEqual([])
    expect(await readFile(legacyPath, "utf8")).toBe(savedRaw)
  }))

test("a legacy font list migrates once and a later legacy edit never replaces the manifest", () =>
  temporary(async root => {
    await mkdir(join(root, "tmp", "fonts", "assets"), { recursive: true })
    const bytes = data()
    const font = { id: idOf(bytes), family: "HHFont_" + idOf(bytes),
      name: "legacy.woff2", format: "woff2", size: bytes.length }
    await writeFile(join(root, "tmp", "fonts", "assets", font.id + ".woff2"), bytes)
    const legacyPath = join(root, "tmp", "chat-workspace-ui.json")
    await writeFile(legacyPath, JSON.stringify({ customFonts: [font],
      preferences: preferences(font.family), collapsedRepositories: ["D:/keep"] }))
    const first = createFontHttpBackend(root, host())
    expect((await invoke(first, "fonts")).json().value).toEqual([font])
    await writeFile(legacyPath, JSON.stringify({ customFonts: [], preferences: preferences() }))
    const second = createFontHttpBackend(root, host())
    expect((await invoke(second, "fonts")).json().value).toEqual([font])
    expect((await invoke(second, "font/" + font.id)).body).toEqual(bytes)
    await first.close(); await second.close()
  }))

test("malformed saved metadata remains a six-field list error and old settings are untouched", () =>
  temporary(async root => {
    const legacyPath = join(root, "tmp", "chat-workspace-ui.json")
    await mkdir(join(root, "tmp"), { recursive: true })
    const old = JSON.stringify({ customFonts: [{ id: "bad", family: "unsafe" }],
      preferences: preferences(), collapsedRepositories: ["D:/keep"] })
    await writeFile(legacyPath, old)
    const owner = createFontHttpBackend(root, host())
    const failed = await invoke(owner, "fonts")
    expect(failed.status).toBe(422)
    expect(failed.json().value).toBeNull()
    expect(Object.keys(failed.json().error).sort())
      .toEqual(["causes", "data", "message", "operation", "source", "type"])
    expect(failed.json().error.operation).toBe("list_fonts")
    expect((await invoke(createFontHttpBackend(root, host()), "fonts")).status).toBe(422)
    expect(await readFile(legacyPath, "utf8")).toBe(old)
  }))

test("upload limits, signature checks and sha256 verification fail without leaking files", () =>
  temporary(async root => {
    const owner = createFontHttpBackend(root, host())
    for (const [name, bytes] of [
      ["bad.exe", data()], ["../bad.woff2", data()],
      ["bad.ttf", data()], ["bad.woff", data("wOF2")],
      ["empty.otf", Buffer.alloc(0)],
      ["large.woff2", Buffer.concat([data(), Buffer.alloc(8 * 1024 * 1024)])],
    ] as const) {
      const response = await invoke(owner, "font-upload?name=" + encodeURIComponent(name), "POST", bytes)
      expect(response.status).toBe(422)
      expect(Object.keys(response.json().error).sort())
        .toEqual(["causes", "data", "message", "operation", "source", "type"])
    }
    expect((await invoke(owner, "fonts")).json().value).toEqual([])
    expect(await readdir(join(root, "tmp", "fonts", "assets"))).toEqual([])
    for (const [name, signature, mime] of [
      ["valid.ttf", "\0\x01\0\0", "font/ttf"],
      ["apple.ttf", "true", "font/ttf"],
      ["valid.otf", "OTTO", "font/otf"],
      ["valid.woff", "wOFF", "font/woff"],
    ] as const) {
      const uploaded = await invoke(owner, "font-upload?name=" + name, "POST", data(signature))
      expect(uploaded.status).toBe(200)
      const font = uploaded.json().value
      expect((await invoke(owner, "font/" + font.id)).headers["Content-Type"]).toBe(mime)
      expect((await invoke(owner, "font/" + font.id, "DELETE")).json())
        .toEqual({ value: [], error: null })
    }
    for (let i = 0; i < 20; i++) {
      const result = await invoke(owner, "font-upload?name=Font" + i + ".woff2",
        "POST", data("wOF2", String(i)))
      expect(result.status).toBe(200)
    }
    expect((await invoke(owner, "font-upload?name=overflow.woff2", "POST", data("wOF2", "21"))).status)
      .toBe(422)
    expect(await readdir(join(root, "tmp", "fonts", "assets"))).toHaveLength(20)
    const first = (await invoke(owner, "fonts")).json().value[0]
    await writeFile(join(root, "tmp", "fonts", "assets", first.id + ".woff2"),
      Buffer.alloc(first.size, 65))
    const corrupt = await invoke(owner, "font/" + first.id)
    expect(corrupt.status).toBe(422)
    expect(corrupt.json().error.operation).toBe("read_font")
    await rm(join(root, "tmp", "fonts", "assets", first.id + ".woff2"))
    const missing = await invoke(owner, "font/" + first.id)
    expect(missing.status).toBe(422)
    expect(missing.json().error.operation).toBe("read_font")
    expect(JSON.stringify(missing.json().error)).toContain("ENOENT")
    expect((await invoke(owner, "fonts")).json().value).toHaveLength(20)
    await owner.close()
  }))

test("preferences write failure leaves font metadata and bytes available", () =>
  temporary(async root => {
    const okHost = host()
    const owner = createFontHttpBackend(root, okHost)
    const bytes = data()
    const font = (await invoke(owner, "font-upload?name=keep.woff2", "POST", bytes)).json().value
    await owner.close()
    const failingHost = {
      async request(request: DesktopRequest) {
        if (request.method === "bootstrap") return { uiPreferences: preferences(font.family) }
        throw Error("Preferences disk write failed")
      },
    }
    const restarted = createFontHttpBackend(root, failingHost)
    const failed = await invoke(restarted, "font/" + font.id, "DELETE")
    expect(failed.status).toBe(422)
    expect(failed.json().error.operation).toBe("custom_fonts")
    expect((await invoke(restarted, "fonts")).json().value).toEqual([font])
    expect((await invoke(restarted, "font/" + font.id)).body).toEqual(bytes)
  }))
