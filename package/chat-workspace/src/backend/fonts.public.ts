/** Private Chat Workspace font owner. HTTP authorization and the bearer URL
 * belong to the containing server; font bytes and their manifest live here. */
import { createHash, randomUUID } from "node:crypto"
import { createWriteStream } from "node:fs"
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import { join } from "node:path"
import { pipeline } from "node:stream/promises"
import { isTextAppearance } from "@hh/desktop-protocol"
import type { DesktopRequest } from "@hh/desktop-protocol/types"
import { normalize_error } from "@hh/error-contract"
import type { FontMetadata } from "../fonts/font_metadata.contract.js"

type CustomFont = FontMetadata
type Host = { request(request: DesktopRequest): Promise<unknown> }
type AppearancePreferences = Extract<DesktopRequest, { method: "set_ui_preferences" }>["preferences"]
const formats = {
  ttf: "font/ttf", otf: "font/otf", woff: "font/woff", woff2: "font/woff2",
} as const
type FontFormat = keyof typeof formats
const MAX_BYTES = 8 * 1024 * 1024
const MAX_FONTS = 20
const ID = /^[0-9a-f]{64}$/
const APPEARANCE_KEYS = ["ai", "user", "tool", "repository", "conversation"] as const

function isFont(value: unknown): value is CustomFont {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const font = value as Record<string, unknown>
  return typeof font.id === "string" && ID.test(font.id)
    && font.family === "HHFont_" + font.id && typeof font.name === "string"
    && font.name.length > 0 && font.name.length <= 255
    && !/[\u0000-\u001f\u007f-\u009f/\\]/.test(font.name)
    && typeof font.format === "string" && Object.hasOwn(formats, font.format)
    && Number.isInteger(font.size) && Number(font.size) > 0 && Number(font.size) <= MAX_BYTES
}

function readFonts(value: unknown): CustomFont[] {
  if (!Array.isArray(value) || value.length > MAX_FONTS || !value.every(isFont)
    || new Set(value.map(font => font.id)).size !== value.length)
    throw new TypeError("Invalid saved Chat Workspace custom fonts")
  return value.map(font => ({ ...font }))
}

function assetPath(directory: string, id: string, extension: FontFormat): string {
  if (!ID.test(id) || !Object.hasOwn(formats, extension)) throw Error("Invalid font ID")
  return join(directory, "assets", id + "." + extension)
}

function validFormat(name: string): FontFormat {
  if (!name || name.length > 255 || /[\u0000-\u001f\u007f-\u009f/\\]/.test(name))
    throw Error("Invalid font filename")
  const extension = /\.(ttf|otf|woff|woff2)$/i.exec(name)?.[1]?.toLowerCase()
  if (!extension) throw Error("Supported fonts: .ttf, .otf, .woff, .woff2")
  return extension as FontFormat
}

function validateSignature(format: FontFormat, prefix: Buffer): void {
  const signature = prefix.subarray(0, 4).toString("latin1")
  const valid = format === "ttf" ? signature === "\0\x01\0\0" || signature === "true"
    : format === "otf" ? signature === "OTTO"
      : format === "woff" ? signature === "wOFF" : signature === "wOF2"
  if (!valid) throw Error("Font signature does not match filename format")
}

function responseError(cause: unknown, operation: string) {
  return { value: null, error: normalize_error(cause, { source: "chat_workspace", operation }) }
}

export function createFontHttpBackend(databaseRoot: string, host: Host): {
  handle(req: IncomingMessage, res: ServerResponse, endpoint: string, url: URL): Promise<boolean>
  close(): Promise<void>
} {
  const directory = join(databaseRoot, "tmp", "fonts")
  const manifestPath = join(directory, "manifest.json")
  const legacyPath = join(databaseRoot, "tmp", "chat-workspace-ui.json")
  let initialized = false
  let metadata: unknown
  let queue = Promise.resolve()
  let closed = false
  const serial = <T>(operation: () => Promise<T>): Promise<T> => {
    const pending = queue.then(operation)
    queue = pending.then(() => undefined, () => undefined)
    return pending
  }
  const save = async (value: unknown): Promise<void> => {
    await mkdir(directory, { recursive: true })
    const temporary = join(directory, ".manifest-" + randomUUID() + ".tmp")
    try {
      await writeFile(temporary, JSON.stringify({ customFonts: value }), "utf8")
      await rename(temporary, manifestPath)
    } finally {
      await rm(temporary, { force: true })
    }
  }
  const load = async (): Promise<void> => {
    if (initialized) return
    await mkdir(directory, { recursive: true })
    try {
      const saved: unknown = JSON.parse(await readFile(manifestPath, "utf8"))
      if (!saved || typeof saved !== "object" || Array.isArray(saved)
        || !Object.hasOwn(saved, "customFonts"))
        throw new TypeError("Invalid Chat Workspace font manifest")
      metadata = (saved as { customFonts: unknown }).customFonts
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException)?.code !== "ENOENT") throw cause
      let legacy: unknown = []
      try {
        const old: unknown = JSON.parse(await readFile(legacyPath, "utf8"))
        if (old && typeof old === "object" && !Array.isArray(old)
          && Object.hasOwn(old, "customFonts"))
          legacy = (old as { customFonts: unknown }).customFonts
      } catch (oldCause) {
        if ((oldCause as NodeJS.ErrnoException)?.code !== "ENOENT") throw oldCause
      }
      // Preserve malformed legacy values as-is so list errors stay visible.
      await save(legacy)
      metadata = legacy
    }
    initialized = true
  }
  const fonts = async (): Promise<CustomFont[]> => {
    await load()
    return readFonts(metadata)
  }
  const setFonts = async (next: CustomFont[]): Promise<void> => {
    const detached = readFonts(next)
    await save(detached)
    metadata = detached
  }
  const store = async (name: string, source: AsyncIterable<Uint8Array>): Promise<CustomFont> => {
    const format = validFormat(name)
    const known = await fonts()
    const assets = join(directory, "assets")
    await mkdir(assets, { recursive: true })
    const temporary = join(assets, ".upload-" + randomUUID())
    const hash = createHash("sha256")
    let size = 0
    let prefix = Buffer.alloc(0)
    let failure: unknown
    try {
      await pipeline(source, async function* (input) {
        for await (const part of input) {
          const chunk = Buffer.from(part)
          size += chunk.length
          if (size > MAX_BYTES) throw Error("Font exceeds 8 MiB")
          if (prefix.length < 4)
            prefix = Buffer.concat([prefix, chunk.subarray(0, 4 - prefix.length)])
          hash.update(chunk)
          yield chunk
        }
      }, createWriteStream(temporary, { flags: "wx" }))
      if (!size) throw Error("Tệp đính kèm trống.")
      validateSignature(format, prefix)
      const id = hash.digest("hex")
      const existing = known.find(font => font.id === id)
      if (existing) return existing
      if (known.length >= MAX_FONTS) throw Error("At most 20 uploaded fonts are allowed")
      const next: CustomFont = { id, family: "HHFont_" + id, name, format, size }
      await rename(temporary, assetPath(directory, id, format))
      try {
        await setFonts([...known, next])
      } catch (cause) {
        await rm(assetPath(directory, id, format), { force: true })
        throw cause
      }
      return next
    } catch (cause) {
      failure = normalize_error(cause, { source: "chat_workspace", operation: "store_attachment",
        data: [{ path: temporary }] })
      throw failure
    } finally {
      try {
        await rm(temporary, { force: true })
      } catch (cause) {
        const cleanup = normalize_error(cause, { source: "chat_workspace",
          operation: "cleanup_attachment", data: [{ path: temporary }] })
        if (!failure) throw cleanup
        throw { source: "chat_workspace", operation: "store_attachment", type: "dependency_error",
          message: "Attachment storage and cleanup failed", data: [{ path: temporary }],
          causes: [failure, cleanup] }
      }
    }
  }
  const find = async (id: string): Promise<CustomFont> => {
    if (!ID.test(id)) throw Error("Invalid font ID")
    const font = (await fonts()).find(entry => entry.id === id)
    if (!font) throw Error("Font not found")
    return font
  }
  const read = async (id: string): Promise<{ bytes: Buffer; mime: string }> => {
    try {
      const font = await find(id)
      const path = assetPath(directory, id, font.format)
      const info = await lstat(path)
      if (!info.isFile() || info.size !== font.size)
        throw Error("Font asset changed; please upload it again")
      const bytes = await readFile(path)
      if (bytes.length !== font.size || createHash("sha256").update(bytes).digest("hex") !== id)
        throw Error("Font asset no longer matches its SHA-256 ID")
      return { bytes, mime: formats[font.format] }
    } catch (cause) {
      throw normalize_error(cause, { source: "chat_workspace", operation: "read_font" })
    }
  }
  const clearSavedFont = async (family: string): Promise<void> => {
    const bootstrap = await host.request({ method: "bootstrap" })
    if (!bootstrap || typeof bootstrap !== "object" || !Object.hasOwn(bootstrap, "uiPreferences"))
      return
    const raw = (bootstrap as { uiPreferences?: AppearancePreferences }).uiPreferences
    if (!raw || raw.textAppearance === undefined) return
    if (!isTextAppearance(raw.textAppearance))
      throw new TypeError("Invalid saved Chat Workspace text appearance")
    const appearance = raw.textAppearance
    if (!APPEARANCE_KEYS.some(key => appearance[key].fontFamily === family)) return
    const next = Object.fromEntries(APPEARANCE_KEYS.map(key => [
      key, { ...appearance[key], fontFamily: appearance[key].fontFamily === family
        ? "" : appearance[key].fontFamily },
    ])) as typeof appearance
    await host.request({ method: "set_ui_preferences",
      preferences: { ...raw, textAppearance: next } })
  }
  const remove = async (id: string): Promise<CustomFont[]> => {
    const font = await find(id)
    const remaining = (await fonts()).filter(entry => entry.id !== id)
    await clearSavedFont(font.family)
    await setFonts(remaining)
    await rm(assetPath(directory, id, font.format), { force: true })
    return remaining
  }
  return {
    async handle(req, res, endpoint, url) {
      if (!(endpoint === "fonts" || endpoint === "font-upload" || endpoint.startsWith("font/")))
        return false
      const match = /^font\/([0-9a-f]{64})$/.exec(endpoint)
      if (closed || !(endpoint === "fonts" && req.method === "GET"
        || endpoint === "font-upload" && req.method === "POST"
        || match && (req.method === "GET" || req.method === "DELETE"))) {
        res.writeHead(404).end()
        return true
      }
      try {
        const result = await serial(async () => {
          if (endpoint === "fonts") {
            try { return await fonts() }
            catch (cause) {
              throw normalize_error(cause, { source: "chat_workspace", operation: "list_fonts" })
            }
          }
          if (endpoint === "font-upload") {
            try { return await store(url.searchParams.get("name") ?? "",
              req.iterator({ destroyOnReturn: false })) }
            catch (cause) {
              throw normalize_error(cause, { source: "chat_workspace", operation: "custom_fonts" })
            }
          }
          if (req.method === "GET") return read(match![1]!)
          try { return await remove(match![1]!) }
          catch (cause) {
            throw normalize_error(cause, { source: "chat_workspace", operation: "custom_fonts" })
          }
        })
        const binary = match && req.method === "GET"
        res.writeHead(200, {
          "Content-Type": binary ? (result as { mime: string }).mime : "application/json",
          "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
        })
        res.end(binary ? (result as { bytes: Buffer }).bytes
          : JSON.stringify({ value: result, error: null }))
      } catch (cause) {
        req.resume()
        res.writeHead(422, { "Content-Type": "application/json",
          "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" })
        res.end(JSON.stringify(responseError(cause, "font_" + req.method?.toLowerCase())))
      }
      return true
    },
    async close() {
      closed = true
      await queue
    },
  }
}
