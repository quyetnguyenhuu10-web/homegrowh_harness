import type { FontUploadTransport, FontFaceEnvironment } from "./uploaded_fonts.contract.js"

import type { PersonalizationFont } from "./custom_fonts.contract.js"
export type { FontUploadTransport, FontFaceEnvironment } from "./uploaded_fonts.contract.js"

/** Caller owns the library instance and its lifecycle; this capability manages its FontFace resources.
 * No OS font installation, localStorage, remote font URL or hidden retry. */
export function createUploadedFontLibrary<Font extends PersonalizationFont>(transport: FontUploadTransport<Font>, environment: FontFaceEnvironment = {
  create: (family, bytes) => new FontFace(family, bytes),
  add: face => { document.fonts.add(face) },
  remove: face => { document.fonts.delete(face) },
}, normalizeError: (cause: unknown, context: { source: string; operation: string; data?: unknown[] }) => unknown,
  error: (operation: string, message: string, data?: unknown[]) => {
    source: string; operation: string; type: string; message: string; data: unknown[]; causes: unknown[]
  }, source = "chat_ui_react") {
  let fonts: readonly Font[] = []
  let disposed = false
  const faces = new Map<string, FontFace>()
  const listeners = new Set<() => void>()
  const publish = (next: readonly Font[]) => {
    if (disposed) return
    fonts = Object.freeze(next.map(font => Object.freeze({ ...font })))
    for (const listener of listeners) listener()
  }
  const ensureOpen = () => {
    if (disposed) throw { ...error("font_library", "Font library view is closed"), type: "state_error" }
  }
  const decode = async (family: string, bytes: ArrayBuffer, name: string) => {
    try { return await environment.create(family, bytes).load() }
    catch (cause) { throw normalizeError(cause, { source, operation: "font_decode",
      data: [{ name, size: bytes.byteLength }] }) }
  }
  return {
    snapshot: () => fonts,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    async restore() {
      ensureOpen()
      const saved = await transport.listFonts()
      publish(saved)
      await Promise.all(saved.map(async font => {
        if (faces.has(font.id)) return
        const face = await decode(font.family, await transport.fontBytes(font.id), font.name)
        if (disposed) return
        environment.add(face); faces.set(font.id, face)
      }))
    },
    async upload(file: File) {
      ensureOpen()
      if (!/\.(?:ttf|otf|woff2?)$/i.test(file.name) || file.size <= 0 || file.size > 8 * 1024 * 1024)
        throw { ...error("font_import", "Chọn file TTF, OTF, WOFF hoặc WOFF2 không quá 8 MB.",
          [{ name: file.name, size: file.size }]), type: "validation_error" }
      // Decode before persisting: a corrupt font must not become a saved choice.
      const face = await decode("HHFont_ImportPreview", await file.arrayBuffer(), file.name)
      ensureOpen()
      const saved = await transport.uploadFont(file)
      if (disposed) return
      if (!faces.has(saved.id)) {
        face.family = saved.family
        environment.add(face); faces.set(saved.id, face)
      }
      publish([...fonts.filter(font => font.id !== saved.id), saved])
    },
    async remove(id: string) {
      ensureOpen()
      const remaining = await transport.removeFont(id)
      const face = faces.get(id)
      if (face) { environment.remove(face); faces.delete(id) }
      publish(remaining)
    },
    dispose() {
      disposed = true
      for (const face of faces.values()) environment.remove(face)
      faces.clear(); listeners.clear()
    },
  }
}
