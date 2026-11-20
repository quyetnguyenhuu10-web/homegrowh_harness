import { lstat, readFile, rm } from "node:fs/promises"
import { createHash } from "node:crypto"
import { join } from "node:path"
import type { CustomFont, CustomFontsPort } from "./custom_fonts.contract.js"

export type { CustomFont, CustomFontsPort }
const mime = { ttf: "font/ttf", otf: "font/otf", woff: "font/woff", woff2: "font/woff2" }

/** One workspace owner serializes font mutations; uiState owns the shared JSON
 * write queue, so locale/color writes cannot replace font metadata. */
type NormalizeError = (cause: unknown, context: { source: string; operation: string; data?: unknown[] }) => {
  source: string; operation: string; type: string; message: string; data: unknown[]; causes: unknown[]
}
type FontStorage = {
  assetPath(directory: string, id: string, extension: string): string
  storeAttachmentBytes(directory: string, source: AsyncIterable<Uint8Array>, policy: {
    maxBytes: number; sizeError: string
    classify(prefix: Buffer): { mime: string; extension: string }
  }, normalizeError: NormalizeError): Promise<{ id: string; size: number }>
}
export function createCustomFontsOwner(databaseRoot: string, state: {
  fonts(): CustomFont[]; setFonts(fonts: CustomFont[]): Promise<undefined>;
}, normalizeError: NormalizeError, { assetPath, storeAttachmentBytes }: FontStorage): CustomFontsPort {
  const directory = join(databaseRoot, "tmp", "fonts")
  let mutations = Promise.resolve()
  const serial = <T>(operation: () => Promise<T>): Promise<T> => {
    const pending = mutations.then(operation).catch(cause => {
      throw normalizeError(cause, { source: "chat_workspace", operation: "custom_fonts" })
    })
    mutations = pending.then(() => undefined, () => undefined)
    return pending
  }
  const find = (id: string) => {
    if (!/^[0-9a-f]{64}$/.test(id)) throw Error("Invalid font ID")
    const font = state.fonts().find(item => item.id === id)
    if (!font) throw Error("Font not found")
    return font
  }
  return {
    list: () => {
      try { return state.fonts() }
      catch (cause) { throw normalizeError(cause, { source: "chat_workspace", operation: "list_fonts" }) }
    },
    upload: (name, source) => serial(async () => {
      if (!name || name.length > 255 || /[\u0000-\u001f\u007f-\u009f/\\]/.test(name))
        throw Error("Invalid font filename")
      const extension = /\.(ttf|otf|woff|woff2)$/i.exec(name)?.[1]?.toLowerCase() as CustomFont["format"] | undefined
      if (!extension) throw Error("Supported fonts: .ttf, .otf, .woff, .woff2")
      const asset = await storeAttachmentBytes(directory, source, {
        maxBytes: 8 * 1024 * 1024, sizeError: "Font exceeds 8 MiB",
        classify(prefix) {
          const signature = prefix.subarray(0, 4).toString("latin1")
          const valid = extension === "ttf" ? signature === "\0\x01\0\0" || signature === "true"
            : extension === "otf" ? signature === "OTTO"
              : extension === "woff" ? signature === "wOFF" : signature === "wOF2"
          if (!valid) throw Error("Font signature does not match filename format")
          return { mime: mime[extension], extension }
        },
      }, normalizeError)
      const fonts = state.fonts()
      const existing = fonts.find(font => font.id === asset.id)
      if (existing) return existing
      if (fonts.length >= 20) {
        await rm(assetPath(directory, asset.id, extension), { force: true })
        throw Error("At most 20 uploaded fonts are allowed")
      }
      const font: CustomFont = { id: asset.id, family: `HHFont_${asset.id}`, name,
        format: extension, size: asset.size }
      await state.setFonts([...fonts, font])
      return font
    }),
    async read(id) {
      try {
        const font = find(id)
        const path = assetPath(directory, id, font.format)
        const info = await lstat(path)
        if (!info.isFile() || info.size !== font.size) throw Error("Font asset changed; please upload it again")
        const bytes = await readFile(path)
        if (bytes.length !== font.size || createHash("sha256").update(bytes).digest("hex") !== id)
          throw Error("Font asset no longer matches its SHA-256 ID")
        return { bytes, mime: mime[font.format] }
      } catch (cause) { throw normalizeError(cause, { source: "chat_workspace", operation: "read_font" }) }
    },
    remove: id => serial(async () => {
      const font = find(id)
      const fonts = state.fonts().filter(item => item.id !== id)
      // Remove authorization/references first. Failed byte cleanup is reported,
      // never converted to success; an orphan is not readable through this API.
      await state.setFonts(fonts)
      await rm(assetPath(directory, id, font.format), { force: true })
      return fonts
    }),
  }
}
