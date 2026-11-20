import { isTextAppearance } from "@hh/desktop-protocol"
import { normalize_error } from "@hh/error-contract"
import { expect, test } from "bun:test"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { createUiState } from "../../../backend/src/backend/ui_state.js"
import { createCustomFonts } from "../../../backend/src/backend/custom_fonts.public.js"
import { openChatWorkspaceServer } from "../../../backend/src/server.public.js"
import type { CustomFont } from "../../../backend/src/backend/custom_fonts.contract.js"

const withRoot = async (run: (root: string) => Promise<void>) => {
  const root = await mkdtemp(join(process.cwd(), "hh-fonts-test-"))
  try { await run(root) } finally { await rm(root, { recursive: true, force: true }) }
}
const bytes = (signature = "wOF2", text = "local test font") => Buffer.concat([
  Buffer.from(signature, "latin1"), Buffer.from(text),
])
async function* stream(value: Uint8Array) {
  for (let i = 0; i < value.length; i += 65536) yield value.subarray(i, i + 65536)
}
const sixFields = (error: unknown) => {
  expect(Object.keys(error as object).sort()).toEqual(["causes", "data", "message", "operation", "source", "type"])
}

test("font assets upload, deduplicate, restart, detach and delete without losing preferences", () => withRoot(async root => {
  const state = await createUiState(root, isTextAppearance)
  expect(state.fonts()).toEqual([])
  const fonts = createCustomFonts(root, state, normalize_error)
  const data = bytes()
  const [first, duplicate] = await Promise.all([
    fonts.upload("Local.woff2", stream(data)), fonts.upload("Other Name.WOFF2", stream(data)),
  ])
  expect(duplicate).toEqual(first)
  expect(first).toEqual({ id: createHash("sha256").update(data).digest("hex"),
    family: `HHFont_${createHash("sha256").update(data).digest("hex")}`,
    name: "Local.woff2", format: "woff2", size: data.length })
  const settings = state.preferences()
  const textAppearance = { ai: { fontFamily: first.family, color: "#abcdef" },
    user: { fontFamily: "serif", color: "" }, tool: { fontFamily: "", color: "" },
    repository: { fontFamily: "", color: "" }, conversation: { fontFamily: first.family, color: "" } }
  await Promise.all([state.setPreferences({ ...settings, locale: "en", textAppearance }),
    fonts.upload("Another.otf", stream(bytes("OTTO"))), state.setCollapsed(["D:/repo"])])
  state.fonts()[0]!.name = "Caller mutation"
  const metadata = state.fonts()
  await state.setFonts(metadata)
  metadata[0]!.name = "Caller mutation after setter"
  const restarted = await createUiState(root, isTextAppearance)
  const restored = createCustomFonts(root, restarted, normalize_error)
  expect(restarted.fonts()).toHaveLength(2)
  expect(restarted.fonts()[0]!.name).toBe("Local.woff2")
  expect(await restored.read(first.id)).toEqual({ bytes: data, mime: "font/woff2" })
  expect(restarted.preferences()).toMatchObject({ locale: "en", textAppearance: {
    ai: { fontFamily: first.family, color: "#ABCDEF" }, user: { fontFamily: "serif", color: "" } } })
  expect(await restored.remove(first.id)).toHaveLength(1)
  expect(restarted.preferences().textAppearance).toMatchObject({ ai: { fontFamily: "", color: "#ABCDEF" },
    conversation: { fontFamily: "", color: "" }, user: { fontFamily: "serif", color: "" } })
  await expect(restored.read(first.id)).rejects.toMatchObject({ source: "chat_workspace", operation: "read_font" })
  expect(await readdir(join(root, "tmp", "fonts", "assets"))).toHaveLength(1)
  expect((await createUiState(root, isTextAppearance)).fonts()).toHaveLength(1)
  const disk = JSON.parse(await readFile(join(root, "tmp", "chat-workspace-ui.json"), "utf8"))
  expect(disk.customFonts).toHaveLength(1)
  expect(disk.preferences.locale).toBe("en")
  expect(disk.collapsedRepositories).toEqual(["D:/repo"])
}))

test("old UI files are not migrated on font list; metadata validates and remains detached", () => withRoot(async root => {
  await createUiState(root, isTextAppearance)
  const path = join(root, "tmp", "chat-workspace-ui.json")
  const raw = JSON.stringify({ collapsedRepositories: [], preferences: { locale: "en" } })
  await writeFile(path, raw)
  const state = await createUiState(root, isTextAppearance)
  expect(state.fonts()).toEqual([])
  expect(await readFile(path, "utf8")).toBe(raw)
  expect(() => state.setFonts([{} as CustomFont])).toThrow(TypeError)
  expect(await readFile(path, "utf8")).toBe(raw)
}))

test("font uploads enforce signatures, extension, size, count and traversal limits with cleanup", () => withRoot(async root => {
  const state = await createUiState(root, isTextAppearance)
  const fonts = createCustomFonts(root, state, normalize_error)
  for (const [name, value] of [["bad.exe", bytes()], ["../bad.woff2", bytes()],
    ["bad.ttf", bytes()], ["bad.woff", bytes("wOF2")], ["empty.otf", Buffer.alloc(0)],
    ["large.woff2", Buffer.concat([bytes(), Buffer.alloc(8 * 1024 * 1024)])]] as const) {
    const issue = await fonts.upload(name, stream(value)).catch(cause => cause)
    sixFields(issue)
    expect(state.fonts()).toEqual([])
  }
  expect(await readdir(join(root, "tmp", "fonts", "assets"))).toEqual([])
  for (let i = 0; i < 20; i++) await fonts.upload(`Font${i}.woff2`, stream(bytes("wOF2", String(i))))
  const before = await readFile(join(root, "tmp", "chat-workspace-ui.json"), "utf8")
  await expect(fonts.upload("overflow.woff2", stream(bytes("wOF2", "twenty-one")))).rejects.toMatchObject({
    source: "chat_workspace", operation: "custom_fonts" })
  expect(await readdir(join(root, "tmp", "fonts", "assets"))).toHaveLength(20)
  expect(await readFile(join(root, "tmp", "chat-workspace-ui.json"), "utf8")).toBe(before)
  expect(await fonts.upload("duplicate.woff2", stream(bytes("wOF2", "0")))).toMatchObject({ name: "Font0.woff2" })
  await expect(fonts.read("../escape")).rejects.toMatchObject({ operation: "read_font" })
  await expect(fonts.remove("../escape")).rejects.toMatchObject({ operation: "custom_fonts" })
  await fonts.remove(state.fonts()[0]!.id)
  for (const [name, signature, mime] of [["test.ttf", "\0\x01\0\0", "font/ttf"],
    ["true.ttf", "true", "font/ttf"], ["test.otf", "OTTO", "font/otf"], ["test.woff", "wOFF", "font/woff"]]) {
    const font = await fonts.upload(name!, stream(bytes(signature!)))
    expect((await fonts.read(font.id)).mime).toBe(mime!)
    await fonts.remove(font.id)
  }
}))

test("font HTTP routes share token/origin checks and return bounded upload failures as Result", () => withRoot(async root => {
  const state = await createUiState(root, isTextAppearance)
  const fonts = createCustomFonts(root, state, normalize_error)
  const server = await openChatWorkspaceServer(root, async () => ({}), undefined, undefined, fonts)
  const base = server.url.slice(0, -"index.html".length)
  try {
    const denied = await fetch(base + "fonts", { headers: { origin: "https://unrelated.example" } })
    expect(denied.status).toBe(403)
    expect((await fetch(new URL("/fonts", base))).status).toBe(404)
    expect(await (await fetch(base + "fonts")).json()).toEqual({ value: [], error: null })
    const data = bytes()
    const result = await (await fetch(base + "font-upload?name=My%20Font.woff2", { method: "POST", body: data })).json()
    expect(result.error).toBeNull()
    expect(result.value.name).toBe("My Font.woff2")
    const asset = await fetch(base + "font/" + result.value.id)
    expect(asset.headers.get("content-type")).toBe("font/woff2")
    expect(Buffer.from(await asset.arrayBuffer())).toEqual(data)
    expect(asset.headers.get("x-content-type-options")).toBe("nosniff")
    for (const [name, body] of [["bad.woff2", bytes("oops")],
      ["large.woff2", Buffer.concat([data, Buffer.alloc(8 * 1024 * 1024)])]] as const) {
      const failed = await fetch(base + "font-upload?name=" + name, { method: "POST", body })
      expect(failed.status).toBe(422)
      const envelope = await failed.json()
      expect(envelope.value).toBeNull()
      sixFields(envelope.error)
    }
    expect((await fetch(base + "font/%2e%2e%2fescape")).status).toBe(404)
    const deleted = await fetch(base + "font/" + result.value.id, { method: "DELETE" })
    expect(await deleted.json()).toEqual({ value: [], error: null })
    const missing = await fetch(base + "font/" + result.value.id)
    expect(missing.status).toBe(422)
    sixFields((await missing.json()).error)
  } finally { await server.close() }
}))

test("malformed saved font metadata stays visible as error and unrelated writes preserve it", () => withRoot(async root => {
  const initial = await createUiState(root, isTextAppearance)
  await initial.setCollapsed([])
  const path = join(root, "tmp", "chat-workspace-ui.json")
  const disk = JSON.parse(await readFile(path, "utf8"))
  disk.customFonts = [{ id: "bad", family: "unsafe", format: ["woff2"] }]
  await writeFile(path, JSON.stringify(disk))
  const state = await createUiState(root, isTextAppearance)
  const fonts = createCustomFonts(root, state, normalize_error)
  try { fonts.list(); throw Error("Expected malformed font metadata failure") }
  catch (cause) { sixFields(cause); expect(cause).toMatchObject({ operation: "list_fonts" }) }
  await state.setPreferences({ ...state.preferences(), locale: "en" })
  expect(JSON.parse(await readFile(path, "utf8")).customFonts).toEqual(disk.customFonts)
}))

test("missing or changed font assets report original read errors rather than returning bytes", () => withRoot(async root => {
  const state = await createUiState(root, isTextAppearance)
  const fonts = createCustomFonts(root, state, normalize_error)
  const font = await fonts.upload("Local.woff2", stream(bytes()))
  const path = join(root, "tmp", "fonts", "assets", font.id + ".woff2")
  await writeFile(path, Buffer.alloc(font.size, 65))
  await expect(fonts.read(font.id)).rejects.toMatchObject({ operation: "read_font" })
  await rm(path)
  const error = await fonts.read(font.id).catch(cause => cause)
  sixFields(error)
  expect(JSON.stringify(error)).toContain("ENOENT")
  expect(await fonts.list()).toHaveLength(1)
}))
